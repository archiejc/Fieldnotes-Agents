import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Cpu,
  FileText,
  Loader2,
  Plug,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  SlidersHorizontal,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  ALL_TASK_MODEL_SLOTS,
  type ActiveConversationEngineDTO,
  type AntigravityAcpStatus,
  type CliHarnessId,
  type CliHarnessProviderKind,
  type CliHarnessStatus,
  type CodexCliStatus,
  type DeleteProviderResponse,
  type GoogleComplianceNotice,
  type ModelOnboardingStatus,
  type ModelResetMode,
  type ParserServiceStatus,
  type ProviderAuthMode,
  type ProviderKind,
  type ProviderProfileDTO,
  type ResetModelsRequest,
  type ResetModelsResponse,
  type SlotBindingMode,
  type TaskModelSlot,
  type TestProviderErrorKind,
  type TestProviderRequest,
  type TestProviderResponse,
  type UpdateBindingsRequest,
  type UpsertProviderRequest,
} from '../domain/apiTypes';
import {
  clearModelProviderCredential,
  deleteModelProvider,
  getAntigravityAcpStatus,
  getCliHarnessesStatus,
  getCodexStatus,
  getModelStatus,
  getParserServiceStatus,
  resetModelConfig,
  testModelProvider,
  updateModelBindings,
  upsertModelProvider,
  type CliHarnessesStatusResponse,
} from '../api/client';
import {
  SIDEKICK_CLI_ORDER,
  getCliHarnessCompactLabel,
  getCliHarnessDisplayName,
  isSupportedSidekickCliId,
  useLocale,
} from '../domain/i18n';

const HARNESS_TO_PROVIDER_KIND: Record<CliHarnessId, CliHarnessProviderKind> = {
  codex: 'codex_cli',
  agy: 'antigravity_acp',
  pi: 'pi_cli',
  claude: 'claude_cli',
  dsh: 'dsh_cli',
};

export type SetupChannelTab =
  | 'google'
  | 'codex_cli'
  | 'openai_compatible'
  | 'antigravity_acp'
  | 'local_deploy';

export type SetupFocusTarget = 'google-key' | 'openai-key' | 'local-url' | null;

export const DEFAULT_LOCAL_DEPLOY_BASE_URL = 'http://127.0.0.1:8000/v1';
export const DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC = 60;

const VIRTUAL_PROVIDER_ID_RE = /^(?:local:deterministic|env:|cli:|builtin:)/;

export function isVirtualProviderId(
  providerId: string | null | undefined,
): boolean {
  return Boolean(providerId && VIRTUAL_PROVIDER_ID_RE.test(providerId));
}

export function normalizeProviderOrigin(
  rawUrl: string | null | undefined,
): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  try {
    return new URL(rawUrl.trim()).origin.toLowerCase();
  } catch {
    return null;
  }
}

function isUrlBasedProviderKind(
  kind: ProviderKind,
  baseUrl?: string | null,
): boolean {
  if (kind === 'openai_compatible' || kind === 'pi_cli') return true;
  if (kind === 'gemini_api' && baseUrl && baseUrl.trim().length > 0) {
    return true;
  }
  return false;
}

export function resolveActiveBoundProviderId(
  modelStatus: ModelOnboardingStatus | null | undefined,
  kind?: ProviderKind | null,
): string | null {
  if (!modelStatus?.slots) return null;
  const orderedSlots: TaskModelSlot[] = [
    'deep_reasoning',
    'fast_extract',
    'multimodal_ingest',
    'embedding',
  ];
  for (const slotName of orderedSlots) {
    const binding = modelStatus.slots[slotName];
    if (
      !binding?.configured ||
      !binding.providerId ||
      isVirtualProviderId(binding.providerId)
    ) {
      continue;
    }
    if (!kind) {
      return binding.providerId;
    }
    if (
      binding.providerKind === kind ||
      modelStatus.providers?.some(
        (p) => p.id === binding.providerId && p.kind === kind,
      )
    ) {
      return binding.providerId;
    }
  }
  return null;
}

export function findMatchingSavedProvider(
  providers: ReadonlyArray<ProviderProfileDTO> | null | undefined,
  kind: ProviderKind,
  baseUrl?: string | null,
  preferredActiveProviderId?: string | null,
): ProviderProfileDTO | null {
  if (!providers || providers.length === 0) return null;
  const targetOrigin = normalizeProviderOrigin(baseUrl);
  if (kind === 'openai_compatible') {
    if (!targetOrigin) return null;
    const originMatches = providers.filter(
      (p) =>
        p.kind === kind &&
        normalizeProviderOrigin(p.baseUrl) === targetOrigin,
    );
    if (originMatches.length === 0) return null;
    if (preferredActiveProviderId) {
      const preferred = originMatches.find(
        (p) => p.id === preferredActiveProviderId,
      );
      if (preferred) return preferred;
    }
    return originMatches[0] ?? null;
  }
  const kindMatches = providers.filter((p) => p.kind === kind);
  if (kindMatches.length === 0) return null;
  if (preferredActiveProviderId) {
    const preferred = kindMatches.find(
      (p) => p.id === preferredActiveProviderId,
    );
    if (preferred) return preferred;
  }
  return kindMatches[0] ?? null;
}

export interface AsyncTestResponseGuardInput {
  requestId: number;
  latestRequestId: number;
  requestSnapshotKey: string;
  currentSnapshotKey: string;
}

export function shouldApplyAsyncTestResponse(
  input: AsyncTestResponseGuardInput,
): boolean {
  return (
    input.requestId === input.latestRequestId &&
    input.requestSnapshotKey === input.currentSnapshotKey
  );
}

/**
 * R3-06: monotonic version stamp of a provider profile (config + credential
 * versions). Used to detect refresh responses that lag behind newer state.
 */
export function providerStatusVersionOf(
  provider: Pick<ProviderProfileDTO, "configVersion" | "credentialVersion">,
): number {
  return (provider.configVersion ?? 0) + (provider.credentialVersion ?? 0);
}

/**
 * R3-06: true when a refreshed status response carries an OLDER version of
 * any provider that also exists in the latest seen status. Providers only
 * present in the latest status (deletions) do not make the response stale.
 */
export function isStaleRefreshedStatusResponse(
  nextStatus: ModelOnboardingStatus | null | undefined,
  latestStatus: ModelOnboardingStatus | null | undefined,
): boolean {
  if (!nextStatus || !latestStatus) return false;
  const latestProviders = latestStatus.providers ?? [];
  if (latestProviders.length === 0) return false;
  const nextById = new Map((nextStatus.providers ?? []).map((p) => [p.id, p]));
  for (const latestProvider of latestProviders) {
    const nextProvider = nextById.get(latestProvider.id);
    if (!nextProvider) continue;
    // A different instance token means the same ID was deleted and recreated
    // (versions restart at 1/1): the response is newer, never stale.
    if (nextProvider.instanceToken !== latestProvider.instanceToken) continue;
    if (
      providerStatusVersionOf(nextProvider) <
      providerStatusVersionOf(latestProvider)
    ) {
      return true;
    }
  }
  return false;
}

export interface ModelTestSnapshotParams {
  profileId?: string | null;
  kind: ProviderKind | string;
  googleMode?: 'gemini_api' | 'vertex_adc' | null;
  baseUrl?: string | null;
  modelId?: string | null;
  deepModel?: string | null;
  embedModel?: string | null;
  authMode?: ProviderAuthMode | string | null;
  apiKeyDraft?: string | null;
  hasSavedApiKey?: boolean;
  savedCredentialVersion?: number | null;
  headers?: Record<string, string> | null;
  timeoutSec?: string | number | null;
  vertexProject?: string | null;
  vertexLocation?: string | null;
  vertexCredentialsJson?: string | null;
  hasSavedCredentialsJson?: boolean;
  envKeyDetected?: boolean;
}

function canonicalizeHeadersForSnapshot(
  headers: Record<string, string> | null | undefined,
): Array<[string, string]> {
  if (!headers) return [];
  return Object.keys(headers)
    .sort()
    .map((k) => [k, headers[k] ?? '']);
}

export function buildModelTestSnapshotKey(
  params: ModelTestSnapshotParams,
): string {
  return JSON.stringify({
    profileId: params.profileId ?? null,
    kind: params.kind,
    googleMode: params.googleMode ?? null,
    baseUrl: (params.baseUrl ?? '').trim(),
    modelId: (params.modelId ?? '').trim(),
    deepModel: (params.deepModel ?? '').trim(),
    embedModel: (params.embedModel ?? '').trim(),
    authMode: params.authMode ?? null,
    apiKeyDraft: params.apiKeyDraft ?? '',
    hasSavedApiKey: Boolean(params.hasSavedApiKey),
    savedCredentialVersion: params.savedCredentialVersion ?? 0,
    headers: canonicalizeHeadersForSnapshot(params.headers),
    timeoutSec:
      params.timeoutSec !== undefined && params.timeoutSec !== null
        ? String(params.timeoutSec).trim()
        : '',
    vertexProject: (params.vertexProject ?? '').trim(),
    vertexLocation: (params.vertexLocation ?? '').trim(),
    vertexCredentialsJson: (params.vertexCredentialsJson ?? '').trim(),
    hasSavedCredentialsJson: Boolean(params.hasSavedCredentialsJson),
    envKeyDetected: Boolean(params.envKeyDetected),
  });
}

export interface ProviderVerificationGateParams {
  kind: ProviderKind;
  currentSnapshotKey: string;
  testResult: { res: TestProviderResponse; snapshotKey: string } | null;
  savedProfile: ProviderProfileDTO | null;
  createNew?: boolean;
  baseUrl?: string | null;
  modelId?: string | null;
  deepModel?: string | null;
  embedModel?: string | null;
  draftApiKey?: string | null;
  vertexProject?: string | null;
  vertexLocation?: string | null;
  vertexCredentialsJson?: string | null;
  timeoutSec?: string | number | null;
  envDetected?: ModelOnboardingStatus['envDetected'] | null;
  modelStatusSlots?: ModelOnboardingStatus['slots'] | null;
}

function normalizeBaseUrlForMatch(raw: string | null | undefined): string {
  return (raw ?? '').trim().replace(/\/+$/, '');
}

export function evaluateProviderVerificationGate(
  params: ProviderVerificationGateParams,
): boolean {
  if (params.kind === 'vertex_adc') {
    const rawCreds = (params.vertexCredentialsJson ?? '').trim();
    const validation = validateVertexCredentialsJson(rawCreds);
    if (!validation.valid) {
      return false;
    }
    const hasVertexAuthSource = Boolean(
      params.envDetected?.vertexAdc ||
        rawCreds.length > 0 ||
        params.savedProfile?.extraConfig?.hasCredentialsJson,
    );
    if (!hasVertexAuthSource) {
      return false;
    }
  }

  if (
    params.testResult &&
    params.testResult.snapshotKey === params.currentSnapshotKey &&
    params.testResult.res.ok === true &&
    params.testResult.res.modelMismatch !== true
  ) {
    return true;
  }

  if (params.createNew || !params.savedProfile) {
    return false;
  }
  const prof = params.savedProfile;
  if (prof.enabled !== true || prof.lastTestOk !== true) {
    return false;
  }
  if ((params.draftApiKey ?? '').trim().length > 0) {
    return false;
  }
  if ((params.vertexCredentialsJson ?? '').trim().length > 0) {
    return false;
  }

  if (
    params.kind === 'pi_cli' ||
    params.kind === 'openai_compatible' ||
    (params.kind === 'gemini_api' &&
      ((params.baseUrl ?? '').trim().length > 0 ||
        Boolean(prof.baseUrl?.trim())))
  ) {
    const currentNormUrl = normalizeBaseUrlForMatch(params.baseUrl);
    const savedNormUrl = normalizeBaseUrlForMatch(prof.baseUrl);
    if (currentNormUrl !== savedNormUrl) {
      return false;
    }
    if (prof.verifiedOrigin) {
      const currentOrigin = normalizeProviderOrigin(params.baseUrl);
      if (
        !currentOrigin ||
        currentOrigin !== prof.verifiedOrigin.trim().toLowerCase()
      ) {
        return false;
      }
    }
    if (prof.hasApiKey && !doesSavedOriginMatch(prof, params.baseUrl)) {
      return false;
    }
  }

  if (params.kind === 'gemini_api') {
    if (!prof.hasApiKey && !params.envDetected?.geminiApiKey) {
      return false;
    }
  }

  const savedModel = (prof.verifiedModel ?? prof.defaultModel ?? '').trim();
  const currentModel = (params.modelId ?? '').trim();
  if (currentModel !== savedModel) {
    return false;
  }

  if (params.deepModel !== undefined && params.deepModel !== null) {
    const deepSlot = params.modelStatusSlots?.deep_reasoning;
    const expectedDeep =
      deepSlot?.providerId === prof.id && deepSlot.modelId
        ? deepSlot.modelId.trim()
        : 'gemini-4-hydrogen';
    if (params.deepModel.trim() !== expectedDeep) {
      return false;
    }
  }

  if (params.embedModel !== undefined && params.embedModel !== null) {
    const embSlot = params.modelStatusSlots?.embedding;
    if (params.kind === 'openai_compatible') {
      if (
        embSlot?.providerId !== prof.id &&
        !prof.verifiedCapabilities?.includes('embedding')
      ) {
        return false;
      }
      const expectedOaiEmb =
        embSlot?.providerId === prof.id && embSlot.modelId
          ? embSlot.modelId.trim()
          : 'text-embedding-3-small';
      if (params.embedModel.trim() !== expectedOaiEmb) {
        return false;
      }
    } else {
      const expectedEmb =
        embSlot?.providerId === prof.id && embSlot.modelId
          ? embSlot.modelId.trim()
          : 'gemini-embedding-2';
      if (params.embedModel.trim() !== expectedEmb) {
        return false;
      }
    }
  }

  if (
    params.kind === 'pi_cli' &&
    params.timeoutSec !== undefined &&
    params.timeoutSec !== null
  ) {
    const savedTimeout =
      prof.timeoutSec ??
      prof.extraConfig?.timeoutSec ??
      DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC;
    const curTimeout = Number(String(params.timeoutSec).trim());
    if (
      !Number.isFinite(curTimeout) ||
      Math.round(curTimeout) !== Math.round(savedTimeout)
    ) {
      return false;
    }
  }

  if (params.kind === 'vertex_adc') {
    const savedProj = (prof.extraConfig?.project ?? '').trim();
    if ((params.vertexProject ?? '').trim() !== savedProj) {
      return false;
    }
    const savedLoc = (prof.extraConfig?.location ?? 'us-central1').trim();
    const curLoc = (params.vertexLocation ?? '').trim() || 'us-central1';
    if (curLoc !== savedLoc) {
      return false;
    }
  }

  return true;
}

export function doesSavedOriginMatch(
  savedProvider:
    | Pick<ProviderProfileDTO, 'hasApiKey' | 'baseUrl' | 'credentialOrigin'>
    | null
    | undefined,
  targetBaseUrl?: string | null,
): boolean {
  if (!savedProvider?.hasApiKey) return false;
  const savedOrigin =
    savedProvider.credentialOrigin?.trim().toLowerCase() ||
    normalizeProviderOrigin(savedProvider.baseUrl);
  const targetOrigin = normalizeProviderOrigin(targetBaseUrl);
  return Boolean(savedOrigin && targetOrigin && savedOrigin === targetOrigin);
}

export function resolveAuthModeForRequest(params: {
  kind: ProviderKind;
  draftApiKey: string;
  baseUrl?: string | null;
  savedProvider?:
    | Pick<ProviderProfileDTO, 'hasApiKey' | 'baseUrl' | 'credentialOrigin'>
    | null;
  envKeyDetected?: boolean;
}): ProviderAuthMode {
  if (params.draftApiKey.trim().length > 0) {
    return 'replace';
  }
  if (
    params.kind === 'gemini_api' &&
    params.envKeyDetected &&
    !params.baseUrl?.trim()
  ) {
    return 'saved';
  }
  if (params.savedProvider?.hasApiKey) {
    if (isUrlBasedProviderKind(params.kind, params.baseUrl)) {
      return doesSavedOriginMatch(params.savedProvider, params.baseUrl)
        ? 'saved'
        : 'anonymous';
    }
    return 'saved';
  }
  return 'anonymous';
}

export function buildTestProviderPayload(params: {
  kind: ProviderKind;
  providerId?: string;
  baseUrl?: string | null;
  draftApiKey?: string;
  modelId?: string | null;
  slot?: TaskModelSlot;
  timeoutSec?: number;
  exactModelRequired?: boolean;
  extraConfig?: TestProviderRequest['extraConfig'];
  savedProvider?: ProviderProfileDTO | null;
  envKeyDetected?: boolean;
}): TestProviderRequest {
  const draft = (params.draftApiKey ?? '').trim();
  const authMode = resolveAuthModeForRequest({
    kind: params.kind,
    draftApiKey: draft,
    baseUrl: params.baseUrl,
    savedProvider: params.savedProvider,
    envKeyDetected: params.envKeyDetected,
  });

  const payload: TestProviderRequest = {
    kind: params.kind,
    authMode,
    ...(params.baseUrl !== undefined ? { baseUrl: params.baseUrl } : {}),
    ...(params.modelId !== undefined ? { modelId: params.modelId } : {}),
    ...(params.slot !== undefined ? { slot: params.slot } : {}),
    ...(params.timeoutSec !== undefined ? { timeoutSec: params.timeoutSec } : {}),
    ...(params.exactModelRequired !== undefined
      ? { exactModelRequired: params.exactModelRequired }
      : {}),
    ...(params.extraConfig !== undefined
      ? { extraConfig: params.extraConfig }
      : {}),
  };

  if (authMode === 'replace') {
    payload.apiKey = draft;
    const resolvedId = params.providerId ?? params.savedProvider?.id;
    if (resolvedId) payload.providerId = resolvedId;
  } else if (authMode === 'saved') {
    const resolvedId = params.providerId ?? params.savedProvider?.id;
    if (resolvedId) payload.providerId = resolvedId;
  } else {
    // Explicit anonymous test: blank key, never attach stale origin providerId
    payload.apiKey = '';
  }

  return payload;
}

export function buildSaveProviderPayload(params: {
  id?: string;
  kind: ProviderKind;
  label: string;
  baseUrl?: string | null;
  draftApiKey?: string;
  defaultModel?: string | null;
  timeoutSec?: number;
  extraConfig?: UpsertProviderRequest['extraConfig'];
  enabled?: boolean;
  saveAsDraft?: boolean;
  createNew?: boolean;
  bindSlots?: Partial<Record<TaskModelSlot, string>>;
  slotModes?: Partial<Record<TaskModelSlot, SlotBindingMode>>;
  savedProvider?: ProviderProfileDTO | null;
  envKeyDetected?: boolean;
}): UpsertProviderRequest {
  const draft = (params.draftApiKey ?? '').trim();
  const authMode = resolveAuthModeForRequest({
    kind: params.kind,
    draftApiKey: draft,
    baseUrl: params.baseUrl,
    savedProvider: params.savedProvider,
    envKeyDetected: params.envKeyDetected,
  });

  const resolvedId = params.createNew
    ? undefined
    : params.id ?? params.savedProvider?.id;

  const payload: UpsertProviderRequest = {
    ...(resolvedId ? { id: resolvedId } : {}),
    kind: params.kind,
    label: params.label,
    ...(params.baseUrl !== undefined ? { baseUrl: params.baseUrl } : {}),
    authMode,
    ...(params.defaultModel !== undefined
      ? { defaultModel: params.defaultModel }
      : {}),
    ...(params.timeoutSec !== undefined ? { timeoutSec: params.timeoutSec } : {}),
    ...(params.extraConfig !== undefined
      ? { extraConfig: params.extraConfig }
      : {}),
    enabled: params.saveAsDraft ? false : params.enabled ?? true,
    ...(params.saveAsDraft ? { saveAsDraft: true } : {}),
    ...(params.createNew ? { createNew: true } : {}),
    ...(!params.saveAsDraft && params.bindSlots
      ? { bindSlots: params.bindSlots }
      : {}),
    ...(!params.saveAsDraft && params.slotModes
      ? { slotModes: params.slotModes }
      : {}),
  };

  if (authMode === 'replace') {
    payload.apiKey = draft;
  } else if (authMode === 'anonymous' && params.savedProvider?.hasApiKey) {
    // Origin changed without a replacement key: explicitly clear inherited secret
    payload.apiKey = null;
  }

  return payload;
}

export interface SlotDraftEntry {
  mode: SlotBindingMode;
  providerId: string;
  modelId: string;
}

export function buildInitialSlotDrafts(
  status: ModelOnboardingStatus | null | undefined,
): Record<TaskModelSlot, SlotDraftEntry> {
  const map = {} as Record<TaskModelSlot, SlotDraftEntry>;
  for (const slot of ALL_TASK_MODEL_SLOTS) {
    const b = status?.slots?.[slot];
    if (slot === 'embedding') {
      if (b?.bindingMode === 'disabled') {
        map[slot] = { mode: 'disabled', providerId: '__disabled__', modelId: '' };
      } else if (
        !b ||
        b.bindingMode === 'auto' ||
        b.isVirtualFallback ||
        b.providerKind === 'local_deterministic' ||
        isVirtualProviderId(b.providerId) ||
        !b.providerId
      ) {
        map[slot] = { mode: 'auto', providerId: '__auto__', modelId: '' };
      } else {
        map[slot] = {
          mode: 'explicit',
          providerId: b.providerId,
          modelId: b.modelId?.trim() || SLOT_META[slot].suggestedModel,
        };
      }
      continue;
    }

    if (b?.bindingMode === 'disabled') {
      map[slot] = { mode: 'disabled', providerId: '__disabled__', modelId: '' };
    } else if (
      !b?.providerId ||
      b.bindingMode === 'auto' ||
      b.isVirtualFallback ||
      isVirtualProviderId(b.providerId)
    ) {
      map[slot] = { mode: 'auto', providerId: '', modelId: '' };
    } else {
      map[slot] = {
        mode: 'explicit',
        providerId: b.providerId,
        modelId: b.modelId?.trim() || SLOT_META[slot].suggestedModel,
      };
    }
  }
  return map;
}

export function buildUpdateBindingsPayload(
  slotDrafts: Record<TaskModelSlot, SlotDraftEntry>,
): UpdateBindingsRequest {
  const bindings: UpdateBindingsRequest['bindings'] = ALL_TASK_MODEL_SLOTS.map(
    (slot) => {
      const draft = slotDrafts[slot];
      if (
        !draft ||
        draft.mode === 'auto' ||
        draft.providerId === '__auto__' ||
        draft.providerId === '' ||
        isVirtualProviderId(draft.providerId)
      ) {
        return {
          slot,
          mode: 'auto' as SlotBindingMode,
          providerId: null,
          modelId: null,
        };
      }
      if (draft.mode === 'disabled' || draft.providerId === '__disabled__') {
        return {
          slot,
          mode: 'disabled' as SlotBindingMode,
          providerId: null,
          modelId: null,
        };
      }
      return {
        slot,
        mode: 'explicit' as SlotBindingMode,
        providerId: draft.providerId,
        modelId: draft.modelId.trim() || null,
      };
    },
  );
  return { bindings };
}

export interface VertexCredentialsValidationResult {
  valid: boolean;
  errorZh?: string;
  errorEn?: string;
}

export function validateVertexCredentialsJson(
  rawJson: string,
): VertexCredentialsValidationResult {
  const trimmed = rawJson.trim();
  if (!trimmed) {
    return { valid: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      valid: false,
      errorZh: '服务账号 JSON 语法无效，请检查大括号与引号格式。',
      errorEn: 'Invalid JSON syntax in Vertex service account credentials.',
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      valid: false,
      errorZh: '服务账号凭据必须是 JSON 对象。',
      errorEn: 'Vertex credentials must be a JSON object.',
    };
  }
  const rec = parsed as Record<string, unknown>;
  const credType = typeof rec.type === 'string' ? rec.type.trim() : '';
  if (credType === 'service_account') {
    const emailOk =
      typeof rec.client_email === 'string' && rec.client_email.trim().length > 0;
    const keyOk =
      typeof rec.private_key === 'string' && rec.private_key.trim().length > 0;
    if (!emailOk || !keyOk) {
      return {
        valid: false,
        errorZh:
          'service_account JSON 缺少有效的 client_email 或 private_key 字段。',
        errorEn:
          'service_account JSON must include non-empty client_email and private_key.',
      };
    }
    return { valid: true };
  }
  if (credType === 'authorized_user') {
    const clientOk =
      typeof rec.client_id === 'string' && rec.client_id.trim().length > 0;
    const refreshOk =
      typeof rec.refresh_token === 'string' && rec.refresh_token.trim().length > 0;
    if (!clientOk || !refreshOk) {
      return {
        valid: false,
        errorZh:
          'authorized_user JSON 缺少有效的 client_id 或 refresh_token 字段。',
        errorEn:
          'authorized_user JSON must include non-empty client_id and refresh_token.',
      };
    }
    return { valid: true };
  }
  if (credType === 'external_account') {
    const audOk =
      typeof rec.audience === 'string' && rec.audience.trim().length > 0;
    if (!audOk) {
      return {
        valid: false,
        errorZh: 'external_account JSON 缺少有效的 audience 字段。',
        errorEn: 'external_account JSON must include a non-empty audience.',
      };
    }
    return { valid: true };
  }
  return {
    valid: false,
    errorZh:
      'Vertex 凭据 JSON 的 type 字段无效（需为 service_account、authorized_user 或 external_account）。',
    errorEn:
      'Vertex credentials JSON must specify type "service_account", "authorized_user", or "external_account".',
  };
}

export function computeProviderAffectedSlots(
  modelStatus: ModelOnboardingStatus | null | undefined,
  providerId: string,
): TaskModelSlot[] {
  if (!modelStatus?.slots) return [];
  return ALL_TASK_MODEL_SLOTS.filter(
    (slot) => modelStatus.slots[slot]?.providerId === providerId,
  );
}

export interface ThreeStageDiagnostics {
  reachable: boolean | null;
  inCatalog: boolean | null;
  verified: boolean | null;
  hasAnyStageInfo: boolean;
}

export function formatThreeStageTestDiagnostics(
  res: TestProviderResponse,
): ThreeStageDiagnostics {
  const reachable =
    typeof res.serviceReachable === 'boolean'
      ? res.serviceReachable
      : res.ok
        ? true
        : null;
  const inCatalog =
    res.modelInCatalog !== undefined ? res.modelInCatalog : null;
  const verified =
    res.capability === 'embedding'
      ? typeof res.embeddingVerified === 'boolean'
        ? res.embeddingVerified
        : res.ok
      : typeof res.inferenceVerified === 'boolean'
        ? res.inferenceVerified
        : res.ok;
  const hasAnyStageInfo =
    typeof res.serviceReachable === 'boolean' ||
    res.modelInCatalog !== undefined ||
    typeof res.inferenceVerified === 'boolean' ||
    typeof res.embeddingVerified === 'boolean';
  return {
    reachable,
    inCatalog,
    verified,
    hasAnyStageInfo,
  };
}

export function getCliHarnessHumanSubtitle(id: string, isEn: boolean): string {
  switch (id) {
    case 'codex':
      return isEn
        ? 'Uses your signed-in OpenAI / ChatGPT account'
        : '连接本机已登录的 OpenAI / ChatGPT 账号';
    case 'agy':
      return isEn
        ? 'Connects to your local Google Antigravity assistant'
        : '连接本机 Google Antigravity 桌面助手';
    case 'pi':
      return isEn
        ? 'Connects to a self-hosted local inference service (no API key required)'
        : '直连本机或局域网自建推理服务（免密钥可用）';
    case 'claude':
      return isEn
        ? 'Uses your signed-in Anthropic Claude account'
        : '连接本机已登录的 Anthropic Claude 账号';
    case 'dsh':
      return isEn
        ? 'Uses your configured local DeepSeek account'
        : '连接本机已配置的 DeepSeek 账号';
    default:
      return isEn ? 'Local research assistant engine' : '本地研究助手引擎';
  }
}

function formatSlotBindingSummary(
  binding:
    | {
        configured?: boolean;
        providerKind?: string | null;
        providerLabel?: string | null;
        modelId?: string | null;
        bindingMode?: SlotBindingMode;
        isVirtualFallback?: boolean;
      }
    | null
    | undefined,
  fallbackDesc: string,
  isEn: boolean,
): string {
  if (binding?.bindingMode === 'disabled') {
    return isEn ? 'Disabled' : '已停用';
  }
  if (
    binding?.providerKind === 'local_deterministic' ||
    binding?.modelId === 'deterministic-hash-768'
  ) {
    return isEn
      ? 'Built-in local semantic index · Works offline'
      : '内置本地语义检索 · 离线可用';
  }
  if (!binding?.configured || !binding.providerLabel) {
    return fallbackDesc;
  }
  if (binding.modelId === 'default') {
    return `${binding.providerLabel} · ${isEn ? 'Default model' : '默认模型'}`;
  }
  return binding.modelId
    ? `${binding.providerLabel} · ${binding.modelId}`
    : binding.providerLabel;
}

export interface LocalDeployTestDiagnostic {
  title: string;
  detail: string;
  errorKind: TestProviderErrorKind | 'ok';
}

export function formatLocalDeployTestDiagnostic(
  res: TestProviderResponse,
  isEn: boolean,
  serviceName?: string | null,
): LocalDeployTestDiagnostic {
  if (res.ok && !res.modelMismatch) {
    const modelsCount = res.detectedModels?.length ?? 0;
    const svc = serviceName?.trim() || (isEn ? 'Local Service' : '本地服务');
    const title = isEn
      ? `${svc} · Connected · ${res.latencyMs}ms${modelsCount > 0 ? ` · ${modelsCount} model${modelsCount === 1 ? '' : 's'}` : ''}`
      : `${svc} · 已连通 · ${res.latencyMs}ms${modelsCount > 0 ? ` · 检测到 ${modelsCount} 个模型` : ''}`;
    return {
      title,
      detail: res.message,
      errorKind: 'ok',
    };
  }

  const kind: TestProviderErrorKind = res.modelMismatch
    ? 'model_mismatch'
    : (res.errorKind ?? 'unknown');
  switch (kind) {
    case 'timeout': {
      const sec = res.timeoutSec ?? DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC;
      return {
        title: isEn
          ? `Network Timeout (no response after ${sec}s)`
          : `网络超时（超过 ${sec} 秒未响应）`,
        detail: isEn
          ? `Timed out waiting for the local inference server (not an authentication error). Check server load, model warm-up, or increase Timeout (s). ${res.message}`
          : `请求超过 ${sec} 秒未收到响应（并非鉴权失败）。请检查本地推理服务负载、网络延迟或适当调大超时时间。${res.message}`,
        errorKind: 'timeout',
      };
    }
    case 'network_unreachable':
      return {
        title: isEn
          ? 'Network Unreachable (service offline or port refused)'
          : '网络不通（本地推理服务未启动或端口不可达）',
        detail: isEn
          ? `Could not connect to the target host/port (e.g. ECONNREFUSED). Verify that Kapitsa or your local inference server is running. ${res.message}`
          : `无法连接到目标地址或端口（连接被拒/主机不可达），请检查 Kapitsa 或目标端口服务是否已启动。${res.message}`,
        errorKind: 'network_unreachable',
      };
    case 'auth_failed': {
      const codeLabel = res.httpStatus ? `HTTP ${res.httpStatus}` : 'HTTP 401/403';
      return {
        title: isEn
          ? `Authentication Failed (${codeLabel})`
          : `鉴权失败（${codeLabel}）`,
        detail: isEn
          ? `The server rejected the current credentials (${codeLabel}). Check whether the optional API Key is correct or verify server auth settings.`
          : `服务端拒绝了当前凭据（${codeLabel}），请检查可选 API Key 是否正确或确认服务端鉴权配置。`,
        errorKind: 'auth_failed',
      };
    }
    case 'invalid_url':
      return {
        title: isEn ? 'Invalid Base URL' : 'Base URL 地址无效',
        detail: isEn
          ? 'Please enter a valid http:// or https:// endpoint (for example, http://127.0.0.1:8000/v1).'
          : '请输入有效的 http:// 或 https:// 地址（例如 http://127.0.0.1:8000/v1）。',
        errorKind: 'invalid_url',
      };
    case 'endpoint_not_found':
      return {
        title: isEn
          ? 'Endpoint Not Found (HTTP 404)'
          : '接口路径未找到（HTTP 404）',
        detail: isEn
          ? 'Both /models and /health returned 404. Verify the Base URL path (e.g. ending in /v1).'
          : '/models 与 /health 均返回 404，请检查 Base URL 路径（例如是否需要 /v1 后缀）。',
        errorKind: 'endpoint_not_found',
      };
    case 'model_not_found':
      return {
        title: isEn
          ? 'Model Not Found in Service Catalog'
          : '目标模型不在服务目录中',
        detail: res.message,
        errorKind: 'model_not_found',
      };
    case 'model_mismatch': {
      const requested = res.requestedModel?.trim();
      const effective = res.effectiveModel?.trim();
      const fallbackDetail =
        requested && effective
          ? isEn
            ? `Requested model "${requested}" did not match server response model "${effective}".`
            : `请求模型“${requested}”与服务端实际返回模型“${effective}”不一致。`
          : res.message;
      return {
        title: isEn
          ? 'Model Mismatch (Requested vs Effective)'
          : '模型不匹配（请求模型与实际生效模型不一致）',
        detail: res.message || fallbackDetail,
        errorKind: 'model_mismatch',
      };
    }
    case 'origin_mismatch':
      return {
        title: isEn
          ? 'Origin Changed — Re-enter API Key if Required'
          : '接口地址已变更 · 请按需重填密钥',
        detail: res.message,
        errorKind: 'origin_mismatch',
      };
    case 'server_error': {
      const codeLabel = res.httpStatus ? `HTTP ${res.httpStatus}` : 'HTTP 5xx';
      return {
        title: isEn
          ? `Inference Server Error (${codeLabel})`
          : `本地推理服务内部异常（${codeLabel}）`,
        detail: res.message,
        errorKind: 'server_error',
      };
    }
    default:
      return {
        title: isEn ? 'Connection Check Failed' : '连接检测失败',
        detail: res.message,
        errorKind: 'unknown',
      };
  }
}

export interface SidekickModelSetupCardProps {
  modelStatus: ModelOnboardingStatus | null;
  requiredSlot?: TaskModelSlot | null;
  defaultChannel?: SetupChannelTab;
  initialChannel?: SetupChannelTab;
  focusTarget?: SetupFocusTarget;
  onStatusUpdated?: (nextStatus: ModelOnboardingStatus) => void;
  onCheckCodexStatus?: () => Promise<CodexCliStatus>;
  onCheckAntigravityStatus?: () => Promise<AntigravityAcpStatus>;
  onCheckCliHarnessesStatus?: () => Promise<CliHarnessesStatusResponse>;
  onCheckParserServiceStatus?: () => Promise<ParserServiceStatus>;
  onRefreshModelStatus?: (opts?: {
    refresh?: boolean;
  }) => Promise<ModelOnboardingStatus>;
  onUpsertProvider?: (req: UpsertProviderRequest) => Promise<ModelOnboardingStatus>;
  onClearProviderCredential?: (
    providerId: string,
  ) => Promise<ModelOnboardingStatus>;
  onDeleteProvider?: (providerId: string) => Promise<DeleteProviderResponse>;
  onResetConfig?: (req: ResetModelsRequest) => Promise<ResetModelsResponse>;
  onUpdateBindings?: (
    req: UpdateBindingsRequest,
  ) => Promise<ModelOnboardingStatus>;
  onTestProvider?: (req: TestProviderRequest) => Promise<TestProviderResponse>;
  onOpenPluginConnect?: () => void;
  onOpenPlugins?: () => void;
  onClose?: () => void;
}

const SLOT_META: Record<
  TaskModelSlot,
  {
    title: string;
    zhTitle: string;
    enTitle: string;
    description: string;
    enDescription: string;
    suggestedModel: string;
  }
> = {
  multimodal_ingest: {
    title: '多模态提取',
    zhTitle: '多模态提取',
    enTitle: 'Multimodal Extraction',
    description: '阶段 01 原生文档、音频、照片与视频摘录提取',
    enDescription: 'Stage 01 native document, audio, photo & video excerpt extraction',
    suggestedModel: 'gemini-3.1-flash-lite',
  },
  fast_extract: {
    title: '快速抽取',
    zhTitle: '快速抽取',
    enTitle: 'Fast Extraction',
    description: '混合范围筛选、基础实体抽取与图谱整理',
    enDescription: 'Hybrid scope filtering, entity extraction & graph curation',
    suggestedModel: 'gemini-3.1-flash-lite',
  },
  deep_reasoning: {
    title: '深度推理',
    zhTitle: '深度推理',
    enTitle: 'Deep Reasoning',
    description: '阶段 02 三视角本体归纳、张力识别与证据综合',
    enDescription: 'Stage 02 3-lens ontology induction, tensions & synthesis',
    suggestedModel: 'gemini-4-hydrogen',
  },
  embedding: {
    title: '向量嵌入 (768d)',
    zhTitle: '向量嵌入',
    enTitle: 'Vector Embedding (768d)',
    description: '跨模态共指消解与向量相似度检索',
    enDescription: 'Cross-modal coreference resolution & vector retrieval',
    suggestedModel: 'gemini-embedding-2',
  },
};

const DEFAULT_COMPLIANCE_NOTICE: GoogleComplianceNotice = {
  headline: 'Google 官方接口说明',
  summary: '请使用官方 Gemini 开发者或企业接口驱动分析任务。',
  prohibitedChannelWarning:
    '个人版 Google One AI Pro / AI Ultra 使用封闭的 `agy` OAuth 流程；第三方包裹调用违反 Clause 6 服务条款，存在账号封禁风险。',
  recommendedChannels: [
    'Google AI Studio API Key',
    'Vertex AI ADC',
    'Google Cloud Credits',
  ],
};

const DEFAULT_COMPLIANCE_NOTICE_EN: GoogleComplianceNotice = {
  headline: 'Google Official Endpoint Notes',
  summary: 'Use official Gemini developer or enterprise endpoints for analysis tasks.',
  prohibitedChannelWarning:
    'Consumer Google One AI Pro / AI Ultra uses a closed `agy` OAuth flow; third-party wrapping violates Clause 6 Terms of Service and risks account suspension.',
  recommendedChannels: [
    'Google AI Studio API Key',
    'Vertex AI ADC',
    'Google Cloud Credits',
  ],
};

const DEFAULT_CODEX_STATUS: CodexCliStatus = {
  installed: false,
  loggedIn: false,
  authMode: 'unknown',
  statusText: '点击“检测本机 Codex 登录”检查本机 `codex login status` 状态。',
  eligibleSlots: ['fast_extract', 'deep_reasoning'],
  loginHint: '请在终端运行 `codex login` 完成 ChatGPT Plus/Pro 账号登录。',
};

const DEFAULT_AGY_STATUS: AntigravityAcpStatus = {
  installed: false,
  acpSupported: false,
  loggedIn: false,
  authMode: 'none',
  statusText: '点击“检测本机 ACP”检查本机 `agy acp` 会话状态。',
  eligibleSlots: ['fast_extract', 'deep_reasoning'],
  loginHint: '请在终端运行 `agy acp --login` 或登录本机 Antigravity CLI。',
};

const DEFAULT_CLI_HARNESSES: ReadonlyArray<CliHarnessStatus> = [
  {
    id: 'codex',
    providerKind: 'codex_cli',
    displayName: 'Codex',
    binaryName: 'codex',
    binaryPath: null,
    installed: false,
    loggedIn: false,
    ready: false,
    authMode: 'none',
    statusText: 'Not checked',
    loginHint: 'Run `codex login`',
    eligibleSlots: ['fast_extract', 'deep_reasoning'],
  },
  {
    id: 'agy',
    providerKind: 'antigravity_acp',
    displayName: 'Antigravity',
    binaryName: 'agy',
    binaryPath: null,
    installed: false,
    loggedIn: false,
    ready: false,
    authMode: 'none',
    statusText: 'Not checked',
    loginHint: 'Run `agy acp --login`',
    eligibleSlots: ['fast_extract', 'deep_reasoning'],
  },
  {
    id: 'pi',
    providerKind: 'pi_cli',
    displayName: 'Local Deploy',
    binaryName: '',
    binaryPath: null,
    installed: false,
    loggedIn: false,
    ready: false,
    authMode: 'none',
    statusText: 'Not checked',
    loginHint:
      'Configure Base URL (e.g. http://127.0.0.1:8000/v1); API Key is optional.',
    eligibleSlots: ['fast_extract', 'deep_reasoning'],
  },
  {
    id: 'claude',
    providerKind: 'claude_cli',
    displayName: 'Claude Code',
    binaryName: 'claude',
    binaryPath: null,
    installed: false,
    loggedIn: false,
    ready: false,
    authMode: 'none',
    statusText: 'Not checked',
    loginHint: 'Run `claude auth login`',
    eligibleSlots: ['fast_extract', 'deep_reasoning'],
  },
  {
    id: 'dsh',
    providerKind: 'dsh_cli',
    displayName: 'DeepSeek Harness',
    binaryName: 'dsh',
    binaryPath: null,
    installed: false,
    loggedIn: false,
    ready: false,
    authMode: 'none',
    statusText: 'Not checked',
    loginHint: 'Sign in with DeepSeek Harness (~/.dsh)',
    eligibleSlots: ['fast_extract', 'deep_reasoning'],
  },
];

function isProviderEligibleForSlot(
  provider: { kind: string; eligibleSlots?: ReadonlyArray<TaskModelSlot> },
  slot: TaskModelSlot,
): boolean {
  if (
    (provider.kind === 'codex_cli' ||
      provider.kind === 'antigravity_acp' ||
      provider.kind === 'pi_cli' ||
      provider.kind === 'claude_cli' ||
      provider.kind === 'dsh_cli') &&
    (slot === 'multimodal_ingest' || slot === 'embedding')
  ) {
    return false;
  }
  if (provider.kind === 'local_deterministic' && slot !== 'embedding') {
    return false;
  }
  if (Array.isArray(provider.eligibleSlots) && provider.eligibleSlots.length > 0) {
    return provider.eligibleSlots.includes(slot);
  }
  return true;
}

function resolveSelectedCliHarnessId(
  status: ModelOnboardingStatus | null | undefined,
): CliHarnessId | null {
  if (
    status?.activeCliHarnessId &&
    isSupportedSidekickCliId(status.activeCliHarnessId)
  ) {
    return status.activeCliHarnessId;
  }
  const boundKind =
    status?.slots?.deep_reasoning?.providerKind ??
    status?.slots?.fast_extract?.providerKind ??
    null;
  if (boundKind === 'codex_cli') return 'codex';
  if (boundKind === 'antigravity_acp') return 'agy';
  if (boundKind === 'pi_cli') return 'pi';
  if (boundKind === 'claude_cli') return 'claude';
  if (boundKind === 'dsh_cli') return 'dsh';
  return null;
}

function formatVerifiedTimestamp(
  iso: string | null | undefined,
  isEn: boolean,
): string {
  if (!iso) return isEn ? 'Not verified yet' : '尚未验证';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(isEn ? 'en-US' : 'zh-CN', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function SidekickModelSetupCard({
  modelStatus,
  requiredSlot = null,
  defaultChannel = 'google',
  initialChannel,
  focusTarget = null,
  onStatusUpdated,
  onCheckCodexStatus,
  onCheckAntigravityStatus,
  onCheckCliHarnessesStatus,
  onCheckParserServiceStatus,
  onRefreshModelStatus,
  onUpsertProvider,
  onClearProviderCredential,
  onDeleteProvider,
  onResetConfig,
  onUpdateBindings,
  onTestProvider,
  onOpenPluginConnect,
  onOpenPlugins,
  onClose,
}: SidekickModelSetupCardProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const providers = (modelStatus?.providers ?? []).filter(
    (p) => (p.kind as string) !== 'gemini_cli',
  );
  const oaiProviders = providers.filter((p) => p.kind === 'openai_compatible');
  const activeBoundOaiProviderId = resolveActiveBoundProviderId(
    modelStatus,
    'openai_compatible',
  );
  const activeBoundGoogleProviderId = resolveActiveBoundProviderId(
    modelStatus,
    'gemini_api',
  );
  const activeBoundVertexProviderId = resolveActiveBoundProviderId(
    modelStatus,
    'vertex_adc',
  );
  const initialSavedGoogleProvider = findMatchingSavedProvider(
    providers,
    'gemini_api',
    undefined,
    activeBoundGoogleProviderId,
  );
  const initialSavedVertexProvider = findMatchingSavedProvider(
    providers,
    'vertex_adc',
    undefined,
    activeBoundVertexProviderId,
  );

  const pickInitialOaiProfileId = (
    list: ReadonlyArray<ProviderProfileDTO>,
    preferredId: string | null,
  ): string => {
    if (preferredId && list.some((p) => p.id === preferredId)) {
      return preferredId;
    }
    return list[0]?.id ?? '__new__';
  };

  const buildOaiSlotsForProfile = (
    status: ModelOnboardingStatus | null | undefined,
    profileId: string | null | undefined,
  ): Record<TaskModelSlot, boolean> => {
    if (profileId && status?.slots) {
      const bound: Record<TaskModelSlot, boolean> = {
        multimodal_ingest:
          status.slots.multimodal_ingest?.providerId === profileId &&
          Boolean(status.slots.multimodal_ingest?.configured),
        fast_extract:
          status.slots.fast_extract?.providerId === profileId &&
          Boolean(status.slots.fast_extract?.configured),
        deep_reasoning:
          status.slots.deep_reasoning?.providerId === profileId &&
          Boolean(status.slots.deep_reasoning?.configured),
        embedding:
          status.slots.embedding?.providerId === profileId &&
          Boolean(status.slots.embedding?.configured),
      };
      if (
        bound.multimodal_ingest ||
        bound.fast_extract ||
        bound.deep_reasoning ||
        bound.embedding
      ) {
        return bound;
      }
    }
    return {
      multimodal_ingest: false,
      fast_extract: true,
      deep_reasoning: true,
      embedding: false,
    };
  };

  const initialOaiProfileId = pickInitialOaiProfileId(
    oaiProviders,
    activeBoundOaiProviderId,
  );
  const initialOaiProfile =
    initialOaiProfileId === '__new__'
      ? null
      : oaiProviders.find((p) => p.id === initialOaiProfileId) ?? null;

  const resolvedInitialChannel = initialChannel ?? defaultChannel;
  const [activeChannel, setActiveChannel] = useState<SetupChannelTab>(
    resolvedInitialChannel,
  );
  const [googleMode, setGoogleMode] = useState<'gemini_api' | 'vertex_adc'>(
    'gemini_api',
  );

  // Refs for post-mount focus jumps (B14)
  const googleKeyInputRef = useRef<HTMLInputElement | null>(null);
  const openaiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const localUrlInputRef = useRef<HTMLInputElement | null>(null);
  const [pendingFocusTarget, setPendingFocusTarget] =
    useState<SetupFocusTarget>(focusTarget);

  useEffect(() => {
    if (initialChannel) {
      setActiveChannel(initialChannel);
    }
  }, [initialChannel]);

  useEffect(() => {
    if (focusTarget) {
      setPendingFocusTarget(focusTarget);
    }
  }, [focusTarget]);

  // Google AI Studio drafts (isolated from Vertex ADC drafts — B09)
  const [geminiApiKey, setGeminiApiKey] = useState('');
  const [geminiChatModel, setGeminiChatModel] = useState(() => {
    const fastSlot = modelStatus?.slots?.fast_extract;
    if (fastSlot?.providerKind === 'gemini_api' && fastSlot.modelId) {
      return fastSlot.modelId;
    }
    return initialSavedGoogleProvider?.defaultModel || 'gemini-3.1-flash-lite';
  });
  const [geminiDeepModel, setGeminiDeepModel] = useState(() => {
    const deepSlot = modelStatus?.slots?.deep_reasoning;
    if (deepSlot?.providerKind === 'gemini_api' && deepSlot.modelId) {
      return deepSlot.modelId;
    }
    return 'gemini-4-hydrogen';
  });
  const [geminiEmbedModel, setGeminiEmbedModel] = useState(() => {
    const embSlot = modelStatus?.slots?.embedding;
    if (embSlot?.providerKind === 'gemini_api' && embSlot.modelId) {
      return embSlot.modelId;
    }
    return 'gemini-embedding-2';
  });

  // Vertex ADC drafts (isolated from Google AI Studio drafts — B09)
  const [vertexProject, setVertexProject] = useState(
    () => initialSavedVertexProvider?.extraConfig?.project ?? '',
  );
  const [vertexLocation, setVertexLocation] = useState(
    () => initialSavedVertexProvider?.extraConfig?.location ?? 'us-central1',
  );
  const [vertexCredentialsJson, setVertexCredentialsJson] = useState('');
  const [vertexChatModel, setVertexChatModel] = useState(() => {
    const fastSlot = modelStatus?.slots?.fast_extract;
    if (fastSlot?.providerKind === 'vertex_adc' && fastSlot.modelId) {
      return fastSlot.modelId;
    }
    return initialSavedVertexProvider?.defaultModel || 'gemini-3.1-flash-lite';
  });
  const [vertexDeepModel, setVertexDeepModel] = useState(() => {
    const deepSlot = modelStatus?.slots?.deep_reasoning;
    if (deepSlot?.providerKind === 'vertex_adc' && deepSlot.modelId) {
      return deepSlot.modelId;
    }
    return 'gemini-4-hydrogen';
  });
  const [vertexEmbedModel, setVertexEmbedModel] = useState(() => {
    const embSlot = modelStatus?.slots?.embedding;
    if (embSlot?.providerKind === 'vertex_adc' && embSlot.modelId) {
      return embSlot.modelId;
    }
    return 'gemini-embedding-2';
  });
  const googleFormTouchedRef = useRef<boolean>(false);

  // Codex CLI state
  const [codexStatus, setCodexStatus] = useState<CodexCliStatus>(
    modelStatus?.codexCli ?? DEFAULT_CODEX_STATUS,
  );
  const [checkingCodex, setCheckingCodex] = useState(false);
  const [codexModel, setCodexModel] = useState('default');
  const [codexBindFast, setCodexBindFast] = useState(true);
  const [codexBindDeep, setCodexBindDeep] = useState(true);

  // Antigravity CLI ACP state
  const [agyStatus, setAgyStatus] = useState<AntigravityAcpStatus>(
    modelStatus?.antigravityAcp ?? DEFAULT_AGY_STATUS,
  );
  const [checkingAgy, setCheckingAgy] = useState(false);
  const [agyModel, setAgyModel] = useState('gemini-4-hydrogen');
  const [agyBindFast, setAgyBindFast] = useState(true);
  const [agyBindDeep, setAgyBindDeep] = useState(true);

  // OpenAI-Compatible multi-account selector & form state (F10)
  const [selectedOaiProfileId, setSelectedOaiProfileId] = useState<string>(
    () => initialOaiProfileId,
  );
  const [oaiLabel, setOaiLabel] = useState(
    () =>
      initialOaiProfile?.label ||
      (isEn ? 'OpenAI-Compatible API' : 'OpenAI 兼容接口'),
  );
  const [oaiBaseUrl, setOaiBaseUrl] = useState(
    () => initialOaiProfile?.baseUrl || 'https://api.openai.com/v1',
  );
  const [oaiApiKey, setOaiApiKey] = useState('');
  const [oaiModel, setOaiModel] = useState(
    () => initialOaiProfile?.defaultModel || 'gpt-4o',
  );
  const [oaiEmbedModel, setOaiEmbedModel] = useState(() => {
    const embSlot = modelStatus?.slots?.embedding;
    if (
      initialOaiProfile &&
      embSlot?.providerId === initialOaiProfile.id &&
      embSlot.modelId
    ) {
      return embSlot.modelId;
    }
    return 'text-embedding-3-small';
  });
  const [oaiSlots, setOaiSlots] = useState<Record<TaskModelSlot, boolean>>(() =>
    buildOaiSlotsForProfile(modelStatus, initialOaiProfile?.id),
  );
  const oaiFormTouchedRef = useRef<boolean>(false);

  // 4-task binding matrix state (B01: auto mode for builtin vector)
  const [slotDrafts, setSlotDrafts] = useState<
    Record<TaskModelSlot, SlotDraftEntry>
  >(() => buildInitialSlotDrafts(modelStatus));

  const normalizeDisplayedCliHarnesses = (
    incoming?: ReadonlyArray<CliHarnessStatus>,
  ): CliHarnessStatus[] => {
    const byId = new Map<string, CliHarnessStatus>();
    for (const h of incoming ?? []) {
      if (isSupportedSidekickCliId(h.id)) {
        byId.set(h.id, h);
      }
    }
    return SIDEKICK_CLI_ORDER.map((id) => {
      const found = byId.get(id);
      const fallback =
        DEFAULT_CLI_HARNESSES.find((d) => d.id === id) ??
        DEFAULT_CLI_HARNESSES[0]!;
      const base = found ?? fallback;
      return {
        ...base,
        displayName: getCliHarnessDisplayName(id, locale),
        binaryName: id === 'pi' ? '' : base.binaryName,
      };
    });
  };

  // Host CLI harnesses & local parser runtime state
  const [cliHarnesses, setCliHarnesses] = useState<
    ReadonlyArray<CliHarnessStatus>
  >(() => normalizeDisplayedCliHarnesses(modelStatus?.cliHarnesses));
  const [activeCliHarnessId, setActiveCliHarnessId] =
    useState<CliHarnessId | null>(() =>
      resolveSelectedCliHarnessId(modelStatus),
    );
  const [parserStatus, setParserStatus] = useState<ParserServiceStatus | null>(
    modelStatus?.parserService ?? null,
  );
  const [checkingRuntime, setCheckingRuntime] = useState(false);

  // Local Deploy (`pi_cli` + local HTTP OpenAI-compatible inference server) state
  const savedLocalProvider = providers.find((p) => p.kind === 'pi_cli');
  const [localBaseUrl, setLocalBaseUrl] = useState<string>(
    () =>
      savedLocalProvider?.baseUrl ||
      modelStatus?.localDeploy?.baseUrl ||
      DEFAULT_LOCAL_DEPLOY_BASE_URL,
  );
  const [localApiKey, setLocalApiKey] = useState<string>('');
  const [localTimeoutSec, setLocalTimeoutSec] = useState<string>(() =>
    String(
      modelStatus?.localDeploy?.timeoutSec ??
        savedLocalProvider?.timeoutSec ??
        savedLocalProvider?.extraConfig?.timeoutSec ??
        DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
    ),
  );
  const [localModel, setLocalModel] = useState<string>(
    () =>
      savedLocalProvider?.defaultModel ||
      modelStatus?.localDeploy?.defaultModel ||
      modelStatus?.localDeploy?.availableModels?.[0] ||
      '',
  );
  const [localTestResult, setLocalTestResult] = useState<{
    res: TestProviderResponse;
    snapshotKey: string;
  } | null>(null);
  const [localDetectedModels, setLocalDetectedModels] = useState<string[]>(
    () => modelStatus?.localDeploy?.availableModels ?? [],
  );
  // Track unsaved Local Deploy draft edits so Clear Credential NEVER overwrites unsaved baseUrl/model/timeout (B04)
  const localDraftDirtyRef = useRef<boolean>(false);

  // Feedback / async state + F08 monotonic request-ID & snapshot refs
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const busyActionRef = useRef<string | null>(null);
  const updateBusyAction = (next: string | null) => {
    busyActionRef.current = next;
    setBusyAction(next);
  };
  const [testResult, setTestResult] = useState<{
    channel: SetupChannelTab;
    res: TestProviderResponse;
    snapshotKey: string;
  } | null>(null);
  const localTestReqIdRef = useRef<number>(0);
  const channelTestReqIdRef = useRef<number>(0);
  const currentLocalSnapshotRef = useRef<string>('');
  const currentChannelSnapshotRef = useRef<string>('');
  const statusFetchSeqRef = useRef<number>(0);
  const refreshRunIdRef = useRef<number>(0);
  const prevModelStatusRef = useRef<ModelOnboardingStatus | null>(modelStatus);
  const latestModelStatusRef = useRef<ModelOnboardingStatus | null>(modelStatus);

  const [savedDraftBannerTarget, setSavedDraftBannerTarget] = useState<
    'local' | 'google' | 'openai' | null
  >(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const [resetConfirmation, setResetConfirmation] = useState<string | null>(
    null,
  );
  const [resetMenuOpen, setResetMenuOpen] = useState<boolean>(false);
  const [confirmDeleteProviderId, setConfirmDeleteProviderId] = useState<
    string | null
  >(null);

  useEffect(() => {
    if (prevModelStatusRef.current !== modelStatus) {
      prevModelStatusRef.current = modelStatus;
      latestModelStatusRef.current = modelStatus;
      statusFetchSeqRef.current += 1;
    }
  }, [modelStatus]);

  // Post-mount focus effect (B14)
  useEffect(() => {
    if (!pendingFocusTarget) return;
    const focusFn = () => {
      let targetEl: HTMLInputElement | null = null;
      if (pendingFocusTarget === 'google-key' && activeChannel === 'google') {
        targetEl = googleKeyInputRef.current;
      } else if (
        pendingFocusTarget === 'openai-key' &&
        activeChannel === 'openai_compatible'
      ) {
        targetEl = openaiKeyInputRef.current;
      } else if (pendingFocusTarget === 'local-url') {
        targetEl = localUrlInputRef.current;
      }
      if (targetEl) {
        targetEl.focus();
        targetEl.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
        setPendingFocusTarget(null);
      }
    };
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      const rafId = window.requestAnimationFrame(focusFn);
      return () => window.cancelAnimationFrame(rafId);
    }
    const timer = setTimeout(focusFn, 0);
    return () => clearTimeout(timer);
  }, [pendingFocusTarget, activeChannel, googleMode]);

  useEffect(() => {
    if (modelStatus?.codexCli) {
      setCodexStatus(modelStatus.codexCli);
    }
    if (modelStatus?.antigravityAcp) {
      setAgyStatus(modelStatus.antigravityAcp);
    }
    if (modelStatus?.cliHarnesses && modelStatus.cliHarnesses.length > 0) {
      setCliHarnesses(normalizeDisplayedCliHarnesses(modelStatus.cliHarnesses));
    }
    if (modelStatus) {
      setActiveCliHarnessId(resolveSelectedCliHarnessId(modelStatus));
    }
    if (modelStatus?.parserService !== undefined) {
      setParserStatus(modelStatus.parserService ?? null);
    }

    if (!localDraftDirtyRef.current) {
      const nextLocalProvider = (modelStatus?.providers ?? []).find(
        (p) => p.kind === 'pi_cli',
      );
      const nextLocalBase =
        nextLocalProvider?.baseUrl || modelStatus?.localDeploy?.baseUrl;
      if (nextLocalBase) {
        setLocalBaseUrl(nextLocalBase);
      }
      const nextLocalTimeout =
        modelStatus?.localDeploy?.timeoutSec ??
        nextLocalProvider?.timeoutSec ??
        nextLocalProvider?.extraConfig?.timeoutSec;
      if (
        typeof nextLocalTimeout === 'number' &&
        Number.isFinite(nextLocalTimeout)
      ) {
        setLocalTimeoutSec(String(nextLocalTimeout));
      }
      const nextLocalModel =
        nextLocalProvider?.defaultModel ||
        modelStatus?.localDeploy?.defaultModel ||
        modelStatus?.localDeploy?.availableModels?.[0];
      if (nextLocalModel) {
        setLocalModel(nextLocalModel);
      }
    }

    if (modelStatus?.localDeploy?.availableModels) {
      setLocalDetectedModels(modelStatus.localDeploy.availableModels);
    }

    const nextProviders = (modelStatus?.providers ?? []).filter(
      (p) => (p.kind as string) !== 'gemini_cli',
    );
    const nextOaiProviders = nextProviders.filter(
      (p) => p.kind === 'openai_compatible',
    );
    const nextActiveOaiId = resolveActiveBoundProviderId(
      modelStatus,
      'openai_compatible',
    );
    if (
      selectedOaiProfileId !== '__new__' &&
      !nextOaiProviders.some((p) => p.id === selectedOaiProfileId)
    ) {
      const fallbackId = pickInitialOaiProfileId(
        nextOaiProviders,
        nextActiveOaiId,
      );
      setSelectedOaiProfileId(fallbackId);
      const fallbackProf =
        fallbackId === '__new__'
          ? null
          : nextOaiProviders.find((p) => p.id === fallbackId) ?? null;
      if (fallbackProf) {
        setOaiLabel(fallbackProf.label);
        setOaiBaseUrl(fallbackProf.baseUrl || 'https://api.openai.com/v1');
        setOaiModel(fallbackProf.defaultModel || 'gpt-4o');
        setOaiSlots(buildOaiSlotsForProfile(modelStatus, fallbackProf.id));
      }
    } else if (
      !oaiFormTouchedRef.current &&
      selectedOaiProfileId === '__new__' &&
      nextOaiProviders.length > 0
    ) {
      const initId = pickInitialOaiProfileId(nextOaiProviders, nextActiveOaiId);
      setSelectedOaiProfileId(initId);
      const initProf = nextOaiProviders.find((p) => p.id === initId) ?? null;
      if (initProf) {
        setOaiLabel(initProf.label);
        setOaiBaseUrl(initProf.baseUrl || 'https://api.openai.com/v1');
        setOaiModel(initProf.defaultModel || 'gpt-4o');
        setOaiSlots(buildOaiSlotsForProfile(modelStatus, initProf.id));
      }
    }

    const fastSlot = modelStatus?.slots?.fast_extract;
    const deepSlot = modelStatus?.slots?.deep_reasoning;
    if (!googleFormTouchedRef.current) {
      if (fastSlot?.providerKind === 'gemini_api' && fastSlot.modelId) {
        setGeminiChatModel(fastSlot.modelId);
      }
      if (deepSlot?.providerKind === 'gemini_api' && deepSlot.modelId) {
        setGeminiDeepModel(deepSlot.modelId);
      }
      if (fastSlot?.providerKind === 'vertex_adc' && fastSlot.modelId) {
        setVertexChatModel(fastSlot.modelId);
      }
      if (deepSlot?.providerKind === 'vertex_adc' && deepSlot.modelId) {
        setVertexDeepModel(deepSlot.modelId);
      }
      const nextVertexProf = findMatchingSavedProvider(
        nextProviders,
        'vertex_adc',
        undefined,
        resolveActiveBoundProviderId(modelStatus, 'vertex_adc'),
      );
      if (nextVertexProf?.extraConfig?.project !== undefined) {
        setVertexProject(nextVertexProf.extraConfig.project ?? '');
      }
      if (nextVertexProf?.extraConfig?.location !== undefined) {
        setVertexLocation(
          nextVertexProf.extraConfig.location ?? 'us-central1',
        );
      }
    }
    setSlotDrafts(buildInitialSlotDrafts(modelStatus));
  }, [modelStatus, locale, selectedOaiProfileId]);

  const rawCompliance =
    modelStatus?.complianceNotice ?? DEFAULT_COMPLIANCE_NOTICE;
  const compliance =
    isEn && /[\u4e00-\u9fff]/.test(rawCompliance.headline)
      ? DEFAULT_COMPLIANCE_NOTICE_EN
      : rawCompliance;
  const localDeployStatus = modelStatus?.localDeploy ?? null;
  const localSavedKeyOriginMatches = Boolean(
    savedLocalProvider?.hasApiKey &&
      doesSavedOriginMatch(savedLocalProvider, localBaseUrl),
  );
  const localHasApiKey = Boolean(
    localSavedKeyOriginMatches ||
      (localDeployStatus?.hasApiKey &&
        normalizeProviderOrigin(localDeployStatus.baseUrl) ===
          normalizeProviderOrigin(localBaseUrl)),
  );
  const localHasAnySavedKey = Boolean(
    savedLocalProvider?.hasApiKey || localDeployStatus?.hasApiKey,
  );
  const savedGoogleProvider = findMatchingSavedProvider(
    providers,
    'gemini_api',
    undefined,
    activeBoundGoogleProviderId,
  );
  const savedVertexProvider = findMatchingSavedProvider(
    providers,
    'vertex_adc',
    undefined,
    activeBoundVertexProviderId,
  );
  const selectedOaiProfile =
    selectedOaiProfileId === '__new__'
      ? null
      : oaiProviders.find((p) => p.id === selectedOaiProfileId) ?? null;
  const savedOaiProvider = selectedOaiProfile;
  const oaiSavedKeyOriginMatches = Boolean(
    savedOaiProvider?.hasApiKey &&
      doesSavedOriginMatch(savedOaiProvider, oaiBaseUrl),
  );

  // Canonical field-snapshot keys for F08 & F03
  const currentLocalSnapshotKey = buildModelTestSnapshotKey({
    profileId: savedLocalProvider?.id ?? null,
    kind: 'pi_cli',
    baseUrl: localBaseUrl,
    modelId: localModel,
    authMode: resolveAuthModeForRequest({
      kind: 'pi_cli',
      draftApiKey: localApiKey,
      baseUrl: localBaseUrl,
      savedProvider: savedLocalProvider,
    }),
    apiKeyDraft: localApiKey,
    hasSavedApiKey: localSavedKeyOriginMatches,
    savedCredentialVersion: savedLocalProvider?.credentialVersion ?? 0,
    timeoutSec: localTimeoutSec,
  });
  currentLocalSnapshotRef.current = currentLocalSnapshotKey;

  const currentGoogleSnapshotKey =
    googleMode === 'gemini_api'
      ? buildModelTestSnapshotKey({
          profileId: savedGoogleProvider?.id ?? null,
          kind: 'gemini_api',
          googleMode: 'gemini_api',
          baseUrl: '',
          modelId: geminiChatModel.trim() || 'gemini-3.1-flash-lite',
          deepModel: geminiDeepModel.trim() || 'gemini-4-hydrogen',
          embedModel: geminiEmbedModel.trim() || 'gemini-embedding-2',
          authMode: resolveAuthModeForRequest({
            kind: 'gemini_api',
            draftApiKey: geminiApiKey,
            savedProvider: savedGoogleProvider,
            envKeyDetected: modelStatus?.envDetected?.geminiApiKey,
          }),
          apiKeyDraft: geminiApiKey,
          hasSavedApiKey: Boolean(savedGoogleProvider?.hasApiKey),
          savedCredentialVersion: savedGoogleProvider?.credentialVersion ?? 0,
          envKeyDetected: Boolean(modelStatus?.envDetected?.geminiApiKey),
        })
      : buildModelTestSnapshotKey({
          profileId: savedVertexProvider?.id ?? null,
          kind: 'vertex_adc',
          googleMode: 'vertex_adc',
          baseUrl: '',
          modelId: vertexChatModel.trim() || 'gemini-3.1-flash-lite',
          deepModel: vertexDeepModel.trim() || 'gemini-4-hydrogen',
          embedModel: vertexEmbedModel.trim() || 'gemini-embedding-2',
          authMode:
            vertexCredentialsJson.trim().length > 0
              ? 'replace'
              : savedVertexProvider?.extraConfig?.hasCredentialsJson ||
                  modelStatus?.envDetected?.vertexAdc
                ? 'saved'
                : 'anonymous',
          savedCredentialVersion: savedVertexProvider?.credentialVersion ?? 0,
          vertexProject,
          vertexLocation: vertexLocation.trim() || 'us-central1',
          vertexCredentialsJson,
          hasSavedCredentialsJson: Boolean(
            savedVertexProvider?.extraConfig?.hasCredentialsJson,
          ),
          envKeyDetected: Boolean(modelStatus?.envDetected?.vertexAdc),
        });

  const currentOaiSnapshotKey = buildModelTestSnapshotKey({
    profileId:
      selectedOaiProfileId === '__new__'
        ? '__new__'
        : (selectedOaiProfile?.id ?? null),
    kind: 'openai_compatible',
    baseUrl: oaiBaseUrl,
    modelId: oaiModel,
    embedModel: oaiEmbedModel,
    authMode: resolveAuthModeForRequest({
      kind: 'openai_compatible',
      draftApiKey: oaiApiKey,
      baseUrl: oaiBaseUrl,
      savedProvider: selectedOaiProfile,
    }),
    apiKeyDraft: oaiApiKey,
    hasSavedApiKey: oaiSavedKeyOriginMatches,
    savedCredentialVersion: selectedOaiProfile?.credentialVersion ?? 0,
  });

  const existingAgyProvider = providers.find(
    (p) => p.kind === 'antigravity_acp',
  );
  const currentAgySnapshotKey = buildModelTestSnapshotKey({
    profileId: existingAgyProvider?.id ?? null,
    kind: 'antigravity_acp',
    modelId: agyModel.trim() || 'gemini-4-hydrogen',
  });

  const currentActiveChannelSnapshotKey =
    activeChannel === 'google'
      ? currentGoogleSnapshotKey
      : activeChannel === 'openai_compatible'
        ? currentOaiSnapshotKey
        : activeChannel === 'antigravity_acp'
          ? currentAgySnapshotKey
          : currentLocalSnapshotKey;
  currentChannelSnapshotRef.current = currentActiveChannelSnapshotKey;

  // F03 verification gates for primary Enable/Save buttons
  const localVerifiedForCurrentSnapshot = evaluateProviderVerificationGate({
    kind: 'pi_cli',
    currentSnapshotKey: currentLocalSnapshotKey,
    testResult: localTestResult,
    savedProfile: savedLocalProvider ?? null,
    baseUrl: localBaseUrl,
    modelId: localModel,
    draftApiKey: localApiKey,
    timeoutSec: localTimeoutSec,
    envDetected: modelStatus?.envDetected,
  });

  const googleVerifiedForCurrentSnapshot =
    googleMode === 'gemini_api'
      ? evaluateProviderVerificationGate({
          kind: 'gemini_api',
          currentSnapshotKey: currentGoogleSnapshotKey,
          testResult:
            testResult?.channel === 'google'
              ? { res: testResult.res, snapshotKey: testResult.snapshotKey }
              : null,
          savedProfile: savedGoogleProvider,
          baseUrl: '',
          modelId: geminiChatModel,
          deepModel: geminiDeepModel,
          embedModel: geminiEmbedModel,
          draftApiKey: geminiApiKey,
          envDetected: modelStatus?.envDetected,
          modelStatusSlots: modelStatus?.slots,
        })
      : evaluateProviderVerificationGate({
          kind: 'vertex_adc',
          currentSnapshotKey: currentGoogleSnapshotKey,
          testResult:
            testResult?.channel === 'google'
              ? { res: testResult.res, snapshotKey: testResult.snapshotKey }
              : null,
          savedProfile: savedVertexProvider,
          modelId: vertexChatModel,
          deepModel: vertexDeepModel,
          embedModel: vertexEmbedModel,
          vertexProject,
          vertexLocation,
          vertexCredentialsJson,
          envDetected: modelStatus?.envDetected,
          modelStatusSlots: modelStatus?.slots,
        });

  const oaiVerifiedForCurrentSnapshot = evaluateProviderVerificationGate({
    kind: 'openai_compatible',
    currentSnapshotKey: currentOaiSnapshotKey,
    testResult:
      testResult?.channel === 'openai_compatible'
        ? { res: testResult.res, snapshotKey: testResult.snapshotKey }
        : null,
    savedProfile: selectedOaiProfile,
    createNew: selectedOaiProfileId === '__new__',
    baseUrl: oaiBaseUrl,
    modelId: oaiModel,
    ...(oaiSlots.embedding ? { embedModel: oaiEmbedModel } : {}),
    draftApiKey: oaiApiKey,
    envDetected: modelStatus?.envDetected,
    modelStatusSlots: modelStatus?.slots,
  });

  const localEmbeddingFallback = modelStatus?.localEmbeddingFallback;
  const localEmbeddingEnabled = localEmbeddingFallback?.enabled !== false;

  const parseLocalTimeoutSecInput = (): number => {
    const num = Number(localTimeoutSec.trim());
    if (!Number.isFinite(num)) return DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC;
    return Math.min(600, Math.max(5, Math.round(num)));
  };

  const invalidateLocalTest = () => {
    localTestReqIdRef.current += 1;
    setLocalTestResult(null);
    if (busyActionRef.current === 'test-local-deploy') {
      updateBusyAction(null);
    }
  };

  const invalidateChannelTest = () => {
    channelTestReqIdRef.current += 1;
    setTestResult(null);
    if (
      busyActionRef.current === 'test-google' ||
      busyActionRef.current === 'test-oai' ||
      busyActionRef.current === 'test-agy'
    ) {
      updateBusyAction(null);
    }
  };

  // B02: Changing Base URL immediately clears unsaved key draft & prior test badge
  const handleLocalBaseUrlChange = (nextUrl: string) => {
    localDraftDirtyRef.current = true;
    invalidateLocalTest();
    setLocalBaseUrl(nextUrl);
    setLocalApiKey('');
  };

  const handleOaiBaseUrlChange = (nextUrl: string) => {
    oaiFormTouchedRef.current = true;
    invalidateChannelTest();
    setOaiBaseUrl(nextUrl);
    setOaiApiKey('');
  };

  const handleSelectOaiProfile = (nextId: string) => {
    oaiFormTouchedRef.current = true;
    invalidateChannelTest();
    setOaiApiKey('');
    setFeedbackError(null);
    setFeedbackSuccess(null);
    if (savedDraftBannerTarget === 'openai') {
      setSavedDraftBannerTarget(null);
    }
    if (nextId === '__new__') {
      setSelectedOaiProfileId('__new__');
      setOaiLabel(isEn ? 'OpenAI-Compatible API' : 'OpenAI 兼容接口');
      setOaiBaseUrl('https://api.openai.com/v1');
      setOaiModel('gpt-4o');
      setOaiEmbedModel('text-embedding-3-small');
      setOaiSlots({
        multimodal_ingest: false,
        fast_extract: true,
        deep_reasoning: true,
        embedding: false,
      });
      return;
    }
    const chosen = oaiProviders.find((p) => p.id === nextId);
    if (!chosen) return;
    setSelectedOaiProfileId(chosen.id);
    setOaiLabel(chosen.label);
    setOaiBaseUrl(chosen.baseUrl || 'https://api.openai.com/v1');
    setOaiModel(chosen.defaultModel || 'gpt-4o');
    const embSlot = modelStatus?.slots?.embedding;
    setOaiEmbedModel(
      embSlot?.providerId === chosen.id && embSlot.modelId
        ? embSlot.modelId
        : 'text-embedding-3-small',
    );
    setOaiSlots(buildOaiSlotsForProfile(modelStatus, chosen.id));
  };

  const handleSwitchChannel = (nextChannel: SetupChannelTab) => {
    invalidateChannelTest();
    setActiveChannel(nextChannel);
    setGeminiApiKey('');
    setOaiApiKey('');
    setFeedbackError(null);
    setFeedbackSuccess(null);
  };

  const handleTestLocalDeploy = async () => {
    if (busyActionRef.current !== null) return;
    const timeoutSec = parseLocalTimeoutSecInput();
    const timeoutStr = String(timeoutSec);
    setLocalTimeoutSec(timeoutStr);
    const snapshotKey = buildModelTestSnapshotKey({
      profileId: savedLocalProvider?.id ?? null,
      kind: 'pi_cli',
      baseUrl: localBaseUrl,
      modelId: localModel,
      authMode: resolveAuthModeForRequest({
        kind: 'pi_cli',
        draftApiKey: localApiKey,
        baseUrl: localBaseUrl,
        savedProvider: savedLocalProvider,
      }),
      apiKeyDraft: localApiKey,
      hasSavedApiKey: localSavedKeyOriginMatches,
      savedCredentialVersion: savedLocalProvider?.credentialVersion ?? 0,
      timeoutSec: timeoutStr,
    });
    currentLocalSnapshotRef.current = snapshotKey;
    const reqId = ++localTestReqIdRef.current;

    updateBusyAction('test-local-deploy');
    setFeedbackError(null);
    setFeedbackSuccess(null);
    setLocalTestResult(null);
    try {
      const fn =
        onTestProvider ?? ((r: TestProviderRequest) => testModelProvider(r));
      const payload = buildTestProviderPayload({
        kind: 'pi_cli',
        baseUrl: localBaseUrl.trim(),
        draftApiKey: localApiKey,
        modelId: localModel.trim() || undefined,
        timeoutSec,
        exactModelRequired: Boolean(localModel.trim()),
        savedProvider: savedLocalProvider,
      });
      const res = await fn(payload);
      if (
        !shouldApplyAsyncTestResponse({
          requestId: reqId,
          latestRequestId: localTestReqIdRef.current,
          requestSnapshotKey: snapshotKey,
          currentSnapshotKey: currentLocalSnapshotRef.current,
        })
      ) {
        return;
      }

      let appliedSnapshotKey = snapshotKey;
      if (res.ok && res.detectedModels && res.detectedModels.length > 0) {
        setLocalDetectedModels(res.detectedModels);
        if (!localModel.trim() && res.detectedModels[0]) {
          const autoModel = res.detectedModels[0];
          setLocalModel(autoModel);
          appliedSnapshotKey = buildModelTestSnapshotKey({
            profileId: savedLocalProvider?.id ?? null,
            kind: 'pi_cli',
            baseUrl: localBaseUrl,
            modelId: autoModel,
            authMode: resolveAuthModeForRequest({
              kind: 'pi_cli',
              draftApiKey: localApiKey,
              baseUrl: localBaseUrl,
              savedProvider: savedLocalProvider,
            }),
            apiKeyDraft: localApiKey,
            hasSavedApiKey: localSavedKeyOriginMatches,
            savedCredentialVersion: savedLocalProvider?.credentialVersion ?? 0,
            timeoutSec: timeoutStr,
          });
          currentLocalSnapshotRef.current = appliedSnapshotKey;
        }
      }
      setLocalTestResult({ res, snapshotKey: appliedSnapshotKey });
    } catch (err) {
      if (
        !shouldApplyAsyncTestResponse({
          requestId: reqId,
          latestRequestId: localTestReqIdRef.current,
          requestSnapshotKey: snapshotKey,
          currentSnapshotKey: currentLocalSnapshotRef.current,
        })
      ) {
        return;
      }
      setLocalTestResult({
        snapshotKey,
        res: {
          ok: false,
          latencyMs: 1,
          errorKind: 'network_unreachable',
          serviceReachable: false,
          inferenceVerified: false,
          message:
            err instanceof Error
              ? err.message
              : isEn
                ? 'Local deployment connectivity test failed.'
                : '本地部署连接测试失败。',
        },
      });
    } finally {
      if (
        reqId === localTestReqIdRef.current &&
        busyActionRef.current === 'test-local-deploy'
      ) {
        updateBusyAction(null);
      }
    }
  };

  const handleSaveLocalDeploy = async (
    e?: React.FormEvent,
    asDraft = false,
  ) => {
    e?.preventDefault();
    if (!asDraft && !localVerifiedForCurrentSnapshot) {
      setFeedbackError(
        isEn
          ? 'Please pass a connection test for the current configuration before enabling, or save as an unverified draft.'
          : '请先对当前配置测试连通性通过后再启用，或保存为未验证草稿。',
      );
      return;
    }
    const cleanBase = localBaseUrl.trim() || DEFAULT_LOCAL_DEPLOY_BASE_URL;
    const timeoutSec = parseLocalTimeoutSecInput();
    setLocalTimeoutSec(String(timeoutSec));
    const cleanModel =
      localModel.trim() ||
      localDetectedModels[0] ||
      localDeployStatus?.defaultModel ||
      'default';
    const payload = buildSaveProviderPayload({
      id: savedLocalProvider?.id,
      kind: 'pi_cli',
      label: isEn ? 'Local Deploy' : '本地部署',
      baseUrl: cleanBase,
      draftApiKey: localApiKey,
      defaultModel: cleanModel,
      timeoutSec,
      extraConfig: { timeoutSec },
      enabled: !asDraft,
      saveAsDraft: asDraft,
      bindSlots: asDraft
        ? undefined
        : {
            fast_extract: cleanModel,
            deep_reasoning: cleanModel,
          },
      savedProvider: savedLocalProvider,
    });
    const nextStatus = await runUpsert(
      payload,
      asDraft ? 'save-local-draft' : 'save-local-deploy',
      asDraft,
    );
    if (nextStatus) {
      if (asDraft) {
        setSavedDraftBannerTarget('local');
      } else {
        localDraftDirtyRef.current = false;
        if (savedDraftBannerTarget === 'local') {
          setSavedDraftBannerTarget(null);
        }
      }
      setLocalApiKey('');
    }
  };

  // B04: Clear Credential ONLY via DELETE /credential (preserves unsaved baseUrl/model/timeoutSec)
  const handleClearProviderCredential = async (
    providerId: string,
    clearTarget: 'local' | 'google' | 'openai',
  ) => {
    if (busyActionRef.current !== null) return;
    statusFetchSeqRef.current += 1;
    updateBusyAction(`clear-key-${providerId}`);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      const fn =
        onClearProviderCredential ??
        ((id: string) => clearModelProviderCredential(id));
      const nextStatus = await fn(providerId);
      statusFetchSeqRef.current += 1;
      onStatusUpdated?.(nextStatus);
      if (clearTarget === 'local') {
        invalidateLocalTest();
        setLocalApiKey('');
      } else if (clearTarget === 'google') {
        invalidateChannelTest();
        setGeminiApiKey('');
      } else if (clearTarget === 'openai') {
        invalidateChannelTest();
        setOaiApiKey('');
      }
      setFeedbackSuccess(
        isEn
          ? 'Saved API key cleared. Unsaved form edits were preserved.'
          : '已清空已保存的 API 密钥，表单内未保存的编辑内容已保留。',
      );
    } catch (err) {
      setFeedbackError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to clear API key.'
            : '清空密钥失败。',
      );
    } finally {
      updateBusyAction(null);
    }
  };

  const runUpsert = async (
    req: UpsertProviderRequest,
    tag: string,
    isDraft = false,
  ): Promise<ModelOnboardingStatus | null> => {
    statusFetchSeqRef.current += 1;
    updateBusyAction(tag);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    setResetConfirmation(null);
    try {
      const fn =
        onUpsertProvider ?? ((r: UpsertProviderRequest) => upsertModelProvider(r));
      const nextStatus = await fn(req);
      statusFetchSeqRef.current += 1;
      onStatusUpdated?.(nextStatus);
      setFeedbackSuccess(
        isDraft
          ? isEn
            ? `Saved "${req.label}" as an unverified draft without changing active routing.`
            : `已将“${req.label}”保存为未验证草稿，现有生效路由保持不变。`
          : isEn
            ? `Saved "${req.label}" and updated model bindings across research stages.`
            : `已保存“${req.label}”并更新各研究环节模型绑定。`,
      );
      return nextStatus;
    } catch (err) {
      setFeedbackError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to save model configuration.'
            : '保存模型配置失败。',
      );
      return null;
    } finally {
      updateBusyAction(null);
    }
  };

  const handleSwitchCliHarness = async (harnessId: CliHarnessId) => {
    if (busyActionRef.current !== null) return;
    statusFetchSeqRef.current += 1;
    updateBusyAction(`switch-cli-${harnessId}`);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    setResetConfirmation(null);
    try {
      const kind = HARNESS_TO_PROVIDER_KIND[harnessId];
      const existing = (modelStatus?.providers ?? []).find(
        (p) => p.kind === kind,
      );
      const timeoutSec = parseLocalTimeoutSecInput();
      const chosenModel =
        existing?.defaultModel ||
        (harnessId === 'pi'
          ? localModel.trim() ||
            localDetectedModels[0] ||
            localDeployStatus?.defaultModel ||
            'default'
          : harnessId === 'agy'
            ? agyModel.trim() || 'gemini-4-hydrogen'
            : 'default');
      const fn =
        onUpsertProvider ?? ((r: UpsertProviderRequest) => upsertModelProvider(r));
      const nextStatus = await fn({
        ...(existing?.id ? { id: existing.id } : {}),
        kind,
        label: getCliHarnessDisplayName(harnessId, locale),
        ...(harnessId === 'pi'
          ? {
              baseUrl:
                localBaseUrl.trim() ||
                existing?.baseUrl ||
                DEFAULT_LOCAL_DEPLOY_BASE_URL,
              timeoutSec,
              extraConfig: { timeoutSec },
            }
          : {}),
        defaultModel: chosenModel,
        enabled: true,
        bindSlots: {
          fast_extract: chosenModel,
          deep_reasoning: chosenModel,
        },
      });
      statusFetchSeqRef.current += 1;
      setActiveCliHarnessId(harnessId);
      if (nextStatus) {
        onStatusUpdated?.(nextStatus);
      }
      const displayName = getCliHarnessDisplayName(harnessId, locale);
      setFeedbackSuccess(
        isEn
          ? `Switched active engine to ${displayName}.`
          : `已将默认引擎切换为 ${displayName}。`,
      );
    } catch (err) {
      setFeedbackError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to switch active engine.'
            : '切换默认引擎失败。',
      );
    } finally {
      updateBusyAction(null);
    }
  };

  // B08: Explicit confirmed reset via POST /api/models/reset (NEVER force-binds Codex)
  const handleConfirmReset = async (mode: ModelResetMode) => {
    if (busyActionRef.current !== null) return;
    statusFetchSeqRef.current += 1;
    updateBusyAction(`reset-${mode}`);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    setResetConfirmation(null);
    try {
      const fn =
        onResetConfig ?? ((req: ResetModelsRequest) => resetModelConfig(req));
      const res = await fn({ mode });
      setResetMenuOpen(false);
      // Clear all unsaved key drafts & stale test results
      invalidateLocalTest();
      invalidateChannelTest();
      setSavedDraftBannerTarget(null);
      setGeminiApiKey('');
      setOaiApiKey('');
      setLocalApiKey('');
      setVertexCredentialsJson('');
      if (mode === 'full_local_reset') {
        localDraftDirtyRef.current = false;
        googleFormTouchedRef.current = false;
        oaiFormTouchedRef.current = false;
        setLocalBaseUrl(DEFAULT_LOCAL_DEPLOY_BASE_URL);
        setLocalTimeoutSec(String(DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC));
        setLocalModel('');
        setSelectedOaiProfileId('__new__');
      }
      statusFetchSeqRef.current += 1;
      onStatusUpdated?.(res);
      setResetConfirmation(
        mode === 'routing_only'
          ? isEn
            ? 'Routing reset: manual stage bindings cleared and restored to automatic selection (saved endpoints and keys kept).'
            : '已仅恢复自动选路：手动研究环节绑定已清空，已保存的服务与密钥保留。'
          : isEn
            ? 'Full local reset complete: local saved configurations, keys, and routing bindings cleared.'
            : '已清空本地配置与密钥：所有本地保存的服务、密钥与绑定已清除。',
      );
    } catch (err) {
      setFeedbackError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to reset model configuration.'
            : '重置模型配置失败。',
      );
    } finally {
      updateBusyAction(null);
    }
  };

  const handleConfirmDeleteProvider = async (providerId: string) => {
    if (busyActionRef.current !== null) return;
    statusFetchSeqRef.current += 1;
    updateBusyAction(`delete-${providerId}`);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      const fn =
        onDeleteProvider ?? ((id: string) => deleteModelProvider(id));
      const res = await fn(providerId);
      setConfirmDeleteProviderId(null);
      statusFetchSeqRef.current += 1;
      onStatusUpdated?.(res);
      const affectedNames = (res.affectedSlots ?? [])
        .map((s) => (isEn ? SLOT_META[s].enTitle : SLOT_META[s].zhTitle))
        .join('、');
      setFeedbackSuccess(
        affectedNames
          ? isEn
            ? `Deleted provider. Reset stages: ${affectedNames}.`
            : `已删除该服务配置，以下环节已自动回退：${affectedNames}。`
          : isEn
            ? 'Deleted provider configuration.'
            : '已删除该服务配置。',
      );
    } catch (err) {
      setFeedbackError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to delete provider.'
            : '删除服务配置失败。',
      );
    } finally {
      updateBusyAction(null);
    }
  };

  const runTest = async (
    channel: SetupChannelTab,
    req: TestProviderRequest,
    tag: string,
    snapshotKey: string,
  ) => {
    if (busyActionRef.current !== null) return;
    currentChannelSnapshotRef.current = snapshotKey;
    const reqId = ++channelTestReqIdRef.current;
    updateBusyAction(tag);
    setFeedbackError(null);
    setTestResult(null);
    try {
      const fn =
        onTestProvider ?? ((r: TestProviderRequest) => testModelProvider(r));
      const res = await fn(req);
      if (
        !shouldApplyAsyncTestResponse({
          requestId: reqId,
          latestRequestId: channelTestReqIdRef.current,
          requestSnapshotKey: snapshotKey,
          currentSnapshotKey: currentChannelSnapshotRef.current,
        })
      ) {
        return;
      }
      setTestResult({ channel, res, snapshotKey });
    } catch (err) {
      if (
        !shouldApplyAsyncTestResponse({
          requestId: reqId,
          latestRequestId: channelTestReqIdRef.current,
          requestSnapshotKey: snapshotKey,
          currentSnapshotKey: currentChannelSnapshotRef.current,
        })
      ) {
        return;
      }
      setTestResult({
        channel,
        snapshotKey,
        res: {
          ok: false,
          latencyMs: 0,
          serviceReachable: false,
          inferenceVerified: false,
          message:
            err instanceof Error
              ? err.message
              : isEn
                ? 'Connection check failed.'
                : '连通性检测失败。',
        },
      });
    } finally {
      if (
        reqId === channelTestReqIdRef.current &&
        busyActionRef.current === tag
      ) {
        updateBusyAction(null);
      }
    }
  };

  const handleCheckCodex = async () => {
    setCheckingCodex(true);
    setFeedbackError(null);
    try {
      const fn = onCheckCodexStatus ?? (() => getCodexStatus());
      const status = await fn();
      setCodexStatus(status);
    } catch (err) {
      setFeedbackError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Unable to inspect local Codex CLI status.'
            : '无法检测本机 Codex CLI 状态。',
      );
    } finally {
      setCheckingCodex(false);
    }
  };

  const handleCheckAgy = async () => {
    setCheckingAgy(true);
    setFeedbackError(null);
    try {
      const fn = onCheckAntigravityStatus ?? (() => getAntigravityAcpStatus());
      const status = await fn();
      setAgyStatus(status);
    } catch (err) {
      setFeedbackError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Unable to inspect local Antigravity CLI ACP status.'
            : '无法检测本机 Antigravity CLI ACP 状态。',
      );
    } finally {
      setCheckingAgy(false);
    }
  };

  // B15: Single Refresh button calls getModelStatus({ refresh: true }) + parser check + surfaces errors
  const handleRefreshLocalRuntime = async () => {
    const reqSeq = ++statusFetchSeqRef.current;
    const runId = ++refreshRunIdRef.current;
    setCheckingRuntime(true);
    setFeedbackError(null);
    try {
      const refreshStatusFn =
        onRefreshModelStatus ??
        ((opts?: { refresh?: boolean }) => getModelStatus(opts));
      const checkParserFn =
        onCheckParserServiceStatus ?? (() => getParserServiceStatus());

      const [statusRes, cliRes, parserRes] = await Promise.allSettled([
        refreshStatusFn({ refresh: true }),
        onCheckCliHarnessesStatus
          ? onCheckCliHarnessesStatus()
          : Promise.resolve(null),
        checkParserFn(),
      ]);

      if (reqSeq !== statusFetchSeqRef.current) {
        return;
      }

      const errs: string[] = [];
      // Set when the refreshed /api/models/status response already delivered a
      // same-round parserService that supersedes the parallel /api/parsers/status.
      let refreshedParserService: ModelOnboardingStatus['parserService'] | undefined;

      if (statusRes.status === 'fulfilled' && statusRes.value) {
        const nextStatus = statusRes.value;
        // R3-06: never let a stale refresh response (older provider config /
        // credential versions than the latest seen state) republish an online
        // verdict over newer state.
        if (
          isStaleRefreshedStatusResponse(nextStatus, latestModelStatusRef.current)
        ) {
          return;
        }
        // hq#18 R4 P1-2: the parallel parser check below was issued ALONGSIDE (not
        // after) the forced refresh, so its response may predate the refreshed
        // probe round. Remember that the refreshed model status already carries a
        // same-round parserService so the older parallel result cannot overwrite it.
        refreshedParserService = nextStatus.parserService;
        onStatusUpdated?.(nextStatus);
        if (nextStatus.cliHarnesses && nextStatus.cliHarnesses.length > 0) {
          setCliHarnesses(
            normalizeDisplayedCliHarnesses(nextStatus.cliHarnesses),
          );
        }
        setActiveCliHarnessId(resolveSelectedCliHarnessId(nextStatus));
        if (nextStatus.parserService) {
          setParserStatus(nextStatus.parserService);
        }
        const diag = nextStatus.probeDiagnostics;
        if (diag?.localDeployError) errs.push(diag.localDeployError);
        if (diag?.parserProbeError) errs.push(diag.parserProbeError);
        if (diag?.cliProbeErrors) {
          for (const msg of Object.values(diag.cliProbeErrors)) {
            if (msg) errs.push(msg);
          }
        }
      } else if (statusRes.status === 'rejected') {
        errs.push(
          statusRes.reason instanceof Error
            ? statusRes.reason.message
            : isEn
              ? 'Model status refresh failed.'
              : '模型状态刷新失败。',
        );
      }

      if (cliRes.status === 'fulfilled' && cliRes.value) {
        if (cliRes.value.harnesses.length > 0) {
          setCliHarnesses(normalizeDisplayedCliHarnesses(cliRes.value.harnesses));
        }
        setActiveCliHarnessId(
          cliRes.value.activeHarnessId &&
            isSupportedSidekickCliId(cliRes.value.activeHarnessId)
            ? cliRes.value.activeHarnessId
            : null,
        );
      } else if (cliRes.status === 'rejected') {
        errs.push(
          cliRes.reason instanceof Error
            ? cliRes.reason.message
            : isEn
              ? 'CLI harness check failed.'
              : 'CLI 检测失败。',
        );
      }

      if (parserRes.status === 'fulfilled' && parserRes.value) {
        // R4 P1-2: only adopt the parallel parser probe when the refreshed model
        // status did NOT already return a newer same-round parserService - an
        // older parallel response must never overwrite the fresh one.
        if (!refreshedParserService) {
          setParserStatus(parserRes.value);
        }
        if (parserRes.value.probeError) {
          errs.push(parserRes.value.probeError);
        }
      } else if (parserRes.status === 'rejected') {
        errs.push(
          parserRes.reason instanceof Error
            ? parserRes.reason.message
            : isEn
              ? 'Parser service check failed.'
              : '解析服务检测失败。',
        );
      }

      if (errs.length > 0) {
        setFeedbackError(errs.join(' · '));
      }
    } finally {
      if (runId === refreshRunIdRef.current) {
        setCheckingRuntime(false);
      }
    }
  };

  const handleSaveSlotBindings = async () => {
    statusFetchSeqRef.current += 1;
    updateBusyAction('save-bindings');
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      const payload = buildUpdateBindingsPayload(slotDrafts);
      const fn =
        onUpdateBindings ??
        ((r: UpdateBindingsRequest) => updateModelBindings(r));
      const nextStatus = await fn(payload);
      statusFetchSeqRef.current += 1;
      onStatusUpdated?.(nextStatus);
      setFeedbackSuccess(
        isEn
          ? 'Updated model bindings across all research stages.'
          : '已更新全部研究环节的模型绑定。',
      );
    } catch (err) {
      setFeedbackError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to update research stage bindings.'
            : '更新研究环节绑定失败。',
      );
    } finally {
      updateBusyAction(null);
    }
  };

  const handleTestGoogle = () => {
    if (googleMode === 'gemini_api') {
      void runTest(
        'google',
        buildTestProviderPayload({
          kind: 'gemini_api',
          draftApiKey: geminiApiKey,
          modelId: geminiChatModel.trim() || 'gemini-3.1-flash-lite',
          exactModelRequired: true,
          savedProvider: savedGoogleProvider,
          envKeyDetected: modelStatus?.envDetected?.geminiApiKey,
        }),
        'test-google',
        currentGoogleSnapshotKey,
      );
      return;
    }

    const validation = validateVertexCredentialsJson(vertexCredentialsJson);
    if (!validation.valid) {
      channelTestReqIdRef.current += 1;
      setTestResult({
        channel: 'google',
        snapshotKey: currentGoogleSnapshotKey,
        res: {
          ok: false,
          latencyMs: 0,
          errorKind: 'invalid_credentials_json',
          serviceReachable: false,
          inferenceVerified: false,
          message: isEn ? validation.errorEn! : validation.errorZh!,
        },
      });
      return;
    }

    void runTest(
      'google',
      buildTestProviderPayload({
        kind: 'vertex_adc',
        modelId: vertexChatModel.trim() || 'gemini-3.1-flash-lite',
        exactModelRequired: true,
        extraConfig: {
          project: vertexProject.trim() || undefined,
          location: vertexLocation.trim() || 'us-central1',
          credentialsJson: vertexCredentialsJson.trim() || undefined,
        },
        savedProvider: savedVertexProvider,
      }),
      'test-google',
      currentGoogleSnapshotKey,
    );
  };

  const handleSaveGoogle = async (e?: React.FormEvent, asDraft = false) => {
    e?.preventDefault();
    if (!asDraft && !googleVerifiedForCurrentSnapshot) {
      setFeedbackError(
        isEn
          ? 'Please pass a Gemini connection test for the current configuration before enabling, or save as an unverified draft.'
          : '请先对当前配置测试连通性通过后再启用，或保存为未验证草稿。',
      );
      return;
    }
    if (googleMode === 'gemini_api') {
      const payload = buildSaveProviderPayload({
        id: savedGoogleProvider?.id,
        kind: 'gemini_api',
        label: 'Google AI Studio (Gemini API)',
        draftApiKey: geminiApiKey,
        defaultModel: geminiChatModel.trim() || 'gemini-3.1-flash-lite',
        enabled: !asDraft,
        saveAsDraft: asDraft,
        bindSlots: asDraft
          ? undefined
          : {
              multimodal_ingest:
                geminiChatModel.trim() || 'gemini-3.1-flash-lite',
              fast_extract: geminiChatModel.trim() || 'gemini-3.1-flash-lite',
              deep_reasoning: geminiDeepModel.trim() || 'gemini-4-hydrogen',
              embedding: geminiEmbedModel.trim() || 'gemini-embedding-2',
            },
        savedProvider: savedGoogleProvider,
        envKeyDetected: modelStatus?.envDetected?.geminiApiKey,
      });
      const nextStatus = await runUpsert(payload, 'save-google', asDraft);
      if (nextStatus) {
        setGeminiApiKey('');
        if (asDraft) {
          setSavedDraftBannerTarget('google');
        } else if (savedDraftBannerTarget === 'google') {
          setSavedDraftBannerTarget(null);
        }
      }
      return;
    }

    // Vertex ADC: validate JSON BEFORE upsert/binding (B09)
    const validation = validateVertexCredentialsJson(vertexCredentialsJson);
    if (!validation.valid && !asDraft) {
      setFeedbackError(isEn ? validation.errorEn! : validation.errorZh!);
      return;
    }

    const payload = buildSaveProviderPayload({
      id: savedVertexProvider?.id,
      kind: 'vertex_adc',
      label: 'Google Cloud Vertex AI (ADC)',
      defaultModel: vertexChatModel.trim() || 'gemini-3.1-flash-lite',
      extraConfig: {
        project: vertexProject.trim() || undefined,
        location: vertexLocation.trim() || 'us-central1',
        credentialsJson: vertexCredentialsJson.trim() || undefined,
      },
      enabled: !asDraft,
      saveAsDraft: asDraft,
      bindSlots: asDraft
        ? undefined
        : {
            multimodal_ingest:
              vertexChatModel.trim() || 'gemini-3.1-flash-lite',
            fast_extract: vertexChatModel.trim() || 'gemini-3.1-flash-lite',
            deep_reasoning: vertexDeepModel.trim() || 'gemini-4-hydrogen',
            embedding: vertexEmbedModel.trim() || 'gemini-embedding-2',
          },
      savedProvider: savedVertexProvider,
    });
    const nextStatus = await runUpsert(payload, 'save-vertex', asDraft);
    if (nextStatus) {
      if (asDraft) {
        setSavedDraftBannerTarget('google');
      } else {
        setVertexCredentialsJson('');
        if (savedDraftBannerTarget === 'google') {
          setSavedDraftBannerTarget(null);
        }
      }
    }
  };

  const handleSaveCodex = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanModel = codexModel.trim() || 'default';
    const bindSlots: Partial<Record<TaskModelSlot, string>> = {};
    if (codexBindFast) bindSlots.fast_extract = cleanModel;
    if (codexBindDeep) bindSlots.deep_reasoning = cleanModel;
    const existingCodex = (modelStatus?.providers ?? []).find(
      (p) => p.kind === 'codex_cli',
    );
    void runUpsert(
      {
        ...(existingCodex?.id ? { id: existingCodex.id } : {}),
        kind: 'codex_cli',
        label: 'Local OpenAI Codex CLI',
        defaultModel: cleanModel,
        enabled: true,
        bindSlots,
      },
      'save-codex',
    );
  };

  const handleSaveAgy = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanModel = agyModel.trim() || 'gemini-4-hydrogen';
    const bindSlots: Partial<Record<TaskModelSlot, string>> = {};
    if (agyBindFast) bindSlots.fast_extract = cleanModel;
    if (agyBindDeep) bindSlots.deep_reasoning = cleanModel;
    const existingAgy = (modelStatus?.providers ?? []).find(
      (p) => p.kind === 'antigravity_acp',
    );
    void runUpsert(
      {
        ...(existingAgy?.id ? { id: existingAgy.id } : {}),
        kind: 'antigravity_acp',
        label: 'Local Antigravity CLI (ACP)',
        defaultModel: cleanModel,
        enabled: true,
        bindSlots,
      },
      'save-agy',
    );
  };

  const handleSaveOpenAi = async (e?: React.FormEvent, asDraft = false) => {
    e?.preventDefault();
    if (!asDraft && !oaiVerifiedForCurrentSnapshot) {
      setFeedbackError(
        isEn
          ? 'Please pass a connection test for the current configuration before binding, or save as an unverified draft.'
          : '请先对当前配置测试连通性通过后再保存并绑定，或保存为未验证草稿。',
      );
      return;
    }
    const chatModel = oaiModel.trim() || 'gpt-4o';
    const embedModel = oaiEmbedModel.trim() || 'text-embedding-3-small';
    const cleanBase = oaiBaseUrl.trim() || 'https://api.openai.com/v1';
    const bindSlots: Partial<Record<TaskModelSlot, string>> = {};
    if (oaiSlots.multimodal_ingest) bindSlots.multimodal_ingest = chatModel;
    if (oaiSlots.fast_extract) bindSlots.fast_extract = chatModel;
    if (oaiSlots.deep_reasoning) bindSlots.deep_reasoning = chatModel;
    if (oaiSlots.embedding) bindSlots.embedding = embedModel;

    const creatingNew = selectedOaiProfileId === '__new__';
    const prevOaiIds = new Set(oaiProviders.map((p) => p.id));
    const payload = buildSaveProviderPayload({
      id: creatingNew ? undefined : selectedOaiProfile?.id,
      kind: 'openai_compatible',
      label: oaiLabel.trim() || 'OpenAI-Compatible API',
      baseUrl: cleanBase,
      draftApiKey: oaiApiKey,
      defaultModel: chatModel,
      enabled: !asDraft,
      saveAsDraft: asDraft,
      createNew: creatingNew,
      bindSlots: asDraft ? undefined : bindSlots,
      savedProvider: creatingNew ? null : selectedOaiProfile,
    });
    const nextStatus = await runUpsert(
      payload,
      asDraft ? 'save-oai-draft' : 'save-oai',
      asDraft,
    );
    if (nextStatus) {
      setOaiApiKey('');
      if (asDraft) {
        setSavedDraftBannerTarget('openai');
      } else if (savedDraftBannerTarget === 'openai') {
        setSavedDraftBannerTarget(null);
      }
      if (creatingNew) {
        const created = (nextStatus.providers ?? []).find(
          (p) => p.kind === 'openai_compatible' && !prevOaiIds.has(p.id),
        );
        if (created) {
          setSelectedOaiProfileId(created.id);
        }
      }
    }
  };

  // Resolve Section 1 active conversation engine summary (strictly deep_reasoning -> fast_extract)
  const activeEngine: ActiveConversationEngineDTO | null =
    modelStatus?.activeConversationEngine ??
    ((): ActiveConversationEngineDTO | null => {
      const slot = modelStatus?.slots?.deep_reasoning?.configured
        ? modelStatus.slots.deep_reasoning
        : modelStatus?.slots?.fast_extract?.configured
          ? modelStatus.slots.fast_extract
          : null;
      if (!slot) return null;
      const prof = (modelStatus?.providers ?? []).find(
        (p) => p.id === slot.providerId,
      );
      return {
        configured: Boolean(modelStatus?.configured),
        sourceSlot: (slot.slot === 'deep_reasoning' || slot.slot === 'fast_extract'
          ? slot.slot
          : null) as 'deep_reasoning' | 'fast_extract' | null,
        providerId: slot.providerId,
        providerKind: slot.providerKind,
        serviceLabel:
          slot.providerLabel ?? prof?.label ?? (isEn ? 'AI Engine' : 'AI 引擎'),
        modelId: slot.modelId,
        lastVerifiedAt: prof?.lastTestedAt ?? null,
        lastTestOk: prof?.lastTestOk ?? null,
      };
    })();

  const embeddingDisplayText = (() => {
    const emb = modelStatus?.embeddingStatus;
    if (emb?.mode === 'external') {
      return `${emb.providerLabel} · ${emb.modelId}`;
    }
    return isEn
      ? 'Auto · Offline Keyword Similarity'
      : '自动 · 离线关键词相似度';
  })();

  const renderThreeStageBadges = (
    res: TestProviderResponse,
    testIdPrefix: string,
  ) => {
    const stages = formatThreeStageTestDiagnostics(res);
    if (!stages.hasAnyStageInfo) return null;
    const items = [
      {
        key: 'reachable',
        label: isEn ? 'Reachable' : '服务可达',
        state: stages.reachable,
      },
      {
        key: 'catalog',
        label: isEn ? 'In Catalog' : '模型存在',
        state: stages.inCatalog,
      },
      {
        key: 'verified',
        label: isEn ? 'Verified' : '推理/向量验证通过',
        state: stages.verified,
      },
    ];
    return (
      <div
        data-testid={`${testIdPrefix}-three-stage`}
        className="flex flex-wrap items-center gap-1.5 pt-1 text-[10.5px]"
      >
        {items.map((item) => (
          <span
            key={item.key}
            className={`px-2 py-0.5 rounded-[4px] border ${
              item.state === true
                ? 'border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)] font-medium'
                : item.state === false
                  ? 'border-[var(--danger-border)] bg-[var(--danger-tint)] text-[var(--danger-text)] font-medium'
                  : 'border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)]'
            }`}
          >
            {item.label}:{' '}
            {item.state === true
              ? '✓'
              : item.state === false
                ? '✕'
                : '–'}
          </span>
        ))}
        {res.requestedModel &&
          res.effectiveModel &&
          res.requestedModel !== res.effectiveModel && (
            <span className="text-[10.5px] text-[var(--tension-text)]">
              {isEn
                ? `Requested ${res.requestedModel} -> Effective ${res.effectiveModel}`
                : `请求模型 ${res.requestedModel} -> 实际生效 ${res.effectiveModel}`}
              {res.downgradeReason ? ` (${res.downgradeReason})` : ''}
            </span>
          )}
      </div>
    );
  };

  const renderUnverifiedDraftNotice = (
    target: 'local' | 'google' | 'openai',
    profile: ProviderProfileDTO | null | undefined,
  ) => {
    const draft = profile?.unverifiedDraft ?? null;
    const hasDraftOnProfile = Boolean(profile?.hasUnverifiedDraft || draft);
    const showSavedHere = savedDraftBannerTarget === target;
    if (!hasDraftOnProfile && !showSavedHere) return null;

    const activeLabel = activeEngine?.configured
      ? `${activeEngine.serviceLabel}${activeEngine.modelId ? ` · ${activeEngine.modelId}` : ''}`
      : isEn
        ? 'existing active configuration'
        : '当前已生效配置';

    const draftSummaryParts: string[] = [];
    if (draft?.baseUrl) draftSummaryParts.push(draft.baseUrl);
    if (draft?.defaultModel) draftSummaryParts.push(draft.defaultModel);
    const draftSummary = draftSummaryParts.join(' · ');

    return (
      <div
        role="status"
        data-testid="unverified-draft-notice"
        className="rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] px-2.5 py-2 text-[11px] text-[var(--ink-body)] space-y-1"
      >
        <p className="font-medium text-[var(--ink)]">
          {isEn
            ? `Unverified draft saved separately${draftSummary ? ` (${draftSummary})` : ''}.`
            : `未验证草稿已单独保存${draftSummary ? `（${draftSummary}）` : ''}。`}
        </p>
        <p className="text-[10.5px] text-[var(--ink-secondary)]">
          {isEn
            ? `Your currently active working engine (${activeLabel}) stays enabled and undisturbed.`
            : `当前正在使用的引擎（${activeLabel}）保持启用且未受影响。`}
        </p>
        {draft?.lastTestError && (
          <p className="text-[10.5px] text-[var(--ink-secondary)]">
            {draft.lastTestError}
          </p>
        )}
      </div>
    );
  };

  return (
    <div
      data-testid="sidekick-model-setup-card"
      className="rounded-[8px] p-4 sm:p-5 space-y-4 bg-[var(--surface)] text-[var(--ink)]"
    >
      {/* Header Row */}
      <div className="flex flex-wrap items-start justify-between gap-2 pb-2.5 border-b border-[var(--border-subtle)]">
        <div className="space-y-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="inline-flex items-center gap-1.5">
              <SlidersHorizontal
                className="w-3.5 h-3.5 text-[var(--ink)] shrink-0"
                aria-hidden="true"
              />
              <span className="text-[13px] font-semibold text-[var(--ink)]">
                {isEn ? 'AI Engine & Model Setup' : 'AI 引擎与模型设置'}
              </span>
            </span>
            <span className="text-[11.5px] text-[var(--ink-secondary)]">
              ·{' '}
              {modelStatus?.allSlotsConfigured || modelStatus?.configured
                ? isEn
                  ? 'Model active'
                  : '模型已生效'
                : isEn
                  ? 'Ready for setup'
                  : '待连接对话模型'}
            </span>

            {requiredSlot && (
              <span
                data-testid="required-slot-pill"
                className="px-2 py-0.5 rounded-[5px] border border-[var(--border)] bg-[var(--subtle)] text-[var(--tension-text)] text-[11px] font-semibold inline-flex items-center gap-1"
              >
                <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />
                <span>
                  {isEn
                    ? `Required research stage: ${SLOT_META[requiredSlot].enTitle} (${requiredSlot})`
                    : `需配置研究环节：${SLOT_META[requiredSlot].zhTitle} (${requiredSlot})`}
                </span>
              </span>
            )}
          </div>
          <p
            data-testid="setup-card-concise-subtitle"
            className="text-[11.5px] text-[var(--ink-secondary)] leading-snug"
          >
            {isEn
              ? 'Choose your conversation model, and optionally assign other services for documents and retrieval.'
              : '选择对话模型，按需为文档和检索指定其他服务。'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="engine-reset-defaults-btn"
            disabled={busyAction !== null}
            onClick={() => setResetMenuOpen((prev) => !prev)}
            className="min-h-[28px] px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--ink-body)] inline-flex items-center gap-1 cursor-pointer whitespace-nowrap disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
          >
            {busyAction?.startsWith('reset-') ? (
              <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
            ) : (
              <RotateCcw className="w-3 h-3" aria-hidden="true" />
            )}
            <span>{isEn ? 'Reset Defaults' : '恢复默认'}</span>
          </button>
          {(onOpenPlugins || onOpenPluginConnect) && (
            <button
              type="button"
              data-testid="open-plugin-connect-link"
              onClick={() => (onOpenPlugins ?? onOpenPluginConnect)?.()}
              className="min-h-[28px] px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--accent-text)] hover:underline inline-flex items-center gap-1 cursor-pointer whitespace-nowrap transition-colors"
            >
              <span>{isEn ? 'MCP / Plugins' : 'MCP / 插件'}</span>
            </button>
          )}
          {onClose && (
            <button
              type="button"
              data-testid="engine-settings-close-btn"
              onClick={onClose}
              aria-label={isEn ? 'Close model setup card' : '关闭模型设置卡片'}
              className="min-h-[28px] px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer transition-colors"
            >
              <span>{isEn ? 'Close' : '关闭'}</span>
              <X className="w-3 h-3" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* B08: Split Reset Confirmation Choices */}
      {resetMenuOpen && (
        <div
          data-testid="reset-options-panel"
          className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3 space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-semibold text-[var(--ink)]">
              {isEn ? 'Choose reset scope' : '选择重置范围'}
            </span>
            <button
              type="button"
              onClick={() => setResetMenuOpen(false)}
              className="text-[11px] text-[var(--ink-secondary)] hover:text-[var(--ink)] cursor-pointer"
            >
              {isEn ? 'Cancel' : '取消'}
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <button
              type="button"
              data-testid="reset-routing-only-btn"
              disabled={busyAction !== null}
              onClick={() => void handleConfirmReset('routing_only')}
              className="rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--accent)] px-3 py-2 text-left space-y-0.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
            >
              <span className="block text-[11.5px] font-semibold text-[var(--ink)]">
                {isEn ? 'Reset Routing Only' : '仅恢复自动选路'}
              </span>
              <span className="block text-[10.5px] text-[var(--ink-secondary)]">
                {isEn
                  ? 'Clear manual stage bindings while keeping saved services and keys.'
                  : '清除手动任务绑定，保留已保存的模型服务与密钥。'}
              </span>
            </button>
            <button
              type="button"
              data-testid="reset-full-local-btn"
              disabled={busyAction !== null}
              onClick={() => void handleConfirmReset('full_local_reset')}
              className="rounded-[6px] border border-[var(--danger-border)] bg-[var(--danger-tint)] hover:border-[var(--danger)] px-3 py-2 text-left space-y-0.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
            >
              <span className="block text-[11.5px] font-semibold text-[var(--danger-text)]">
                {isEn ? 'Clear Local Config & Keys' : '清空本地配置与密钥'}
              </span>
              <span className="block text-[10.5px] text-[var(--ink-body)]">
                {isEn
                  ? 'Delete all saved local profiles, API keys, and routing bindings.'
                  : '移除所有本地保存的服务配置、API 密钥与绑定规则。'}
              </span>
            </button>
          </div>
        </div>
      )}

      {resetConfirmation && (
        <div
          role="status"
          data-testid="engine-reset-confirmation"
          className="rounded-[8px] border border-[var(--success-border)] bg-[var(--success-tint)] px-3 py-2 text-[11.5px] font-medium text-[var(--success-text)] flex items-center gap-1.5"
        >
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{resetConfirmation}</span>
        </div>
      )}

      {/* Section 1: Current Conversation Engine + Last Verified + Switch (B13) */}
      <section
        data-testid="active-conversation-engine-section"
        className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3 space-y-2"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11.5px] font-semibold text-[var(--ink)]">
                {isEn ? 'Current Conversation Engine' : '当前对话引擎'}
              </span>
              {activeEngine?.configured ? (
                <span className="text-[11.5px] font-medium text-[var(--ink-body)] tabular-nums">
                  {activeEngine.serviceLabel}
                  {activeEngine.modelId ? ` · ${activeEngine.modelId}` : ''}
                </span>
              ) : (
                <span className="text-[11.5px] text-[var(--ink-secondary)]">
                  {isEn ? 'Not configured' : '未连接'}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[10.5px] text-[var(--ink-secondary)] tabular-nums">
              <span>
                {isEn ? 'Verification: ' : '上次验证：'}
                {activeEngine?.lastTestOk === true
                  ? `${isEn ? 'Passed' : '已通过'} (${formatVerifiedTimestamp(activeEngine.lastVerifiedAt, isEn)})`
                  : activeEngine?.lastTestOk === false
                    ? isEn
                      ? 'Last check failed'
                      : '上次验证失败'
                    : formatVerifiedTimestamp(activeEngine?.lastVerifiedAt, isEn)}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {isEn ? 'Retrieval: ' : '向量检索：'}
                {embeddingDisplayText}
              </span>
            </div>
            {activeEngine?.requestedModel &&
              activeEngine?.effectiveModel &&
              activeEngine.requestedModel !== activeEngine.effectiveModel && (
                <p className="text-[10.5px] text-[var(--tension-text)]">
                  {isEn
                    ? `Requested ${activeEngine.requestedModel} -> Effective ${activeEngine.effectiveModel}`
                    : `请求模型 ${activeEngine.requestedModel} -> 实际生效 ${activeEngine.effectiveModel}`}
                  {activeEngine.downgradeReason
                    ? ` (${activeEngine.downgradeReason})`
                    : ''}
                </p>
              )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => handleSwitchChannel('google')}
              className="h-7 px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--ink-body)] cursor-pointer transition-colors"
            >
              {isEn ? 'Switch Engine' : '切换引擎'}
            </button>
          </div>
        </div>
      </section>

      {!modelStatus?.configured &&
        !cliHarnesses.some(
          (h) =>
            (h.ready && h.loggedIn && !h.probeError) ||
            (h.id === 'pi' && Boolean(localDeployStatus?.healthy)),
        ) && (
          <div
            data-testid="zero-cli-quickstart-guide"
            className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3 space-y-2.5"
          >
            <div className="space-y-0.5">
              <p className="text-[12px] font-semibold text-[var(--ink)]">
                {isEn
                  ? 'Three Ways to Activate Your Research Assistant'
                  : '三种开箱即用方式 · 无需终端也可开始研究'}
              </p>
              <p className="text-[11px] text-[var(--ink-secondary)] leading-snug">
                {isEn
                  ? 'You can explore the built-in sample project right away, or choose any path below when you are ready to analyze your own files.'
                  : '示例项目无需配置即可直接浏览；准备分析自己的研究资料时，可任选下方一种方式接入。'}
              </p>
            </div>
            <div className="grid grid-cols-1 gap-2">
              <button
                type="button"
                data-testid="quickstart-path-local"
                onClick={() => {
                  setPendingFocusTarget('local-url');
                }}
                className="rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--accent)] px-2.5 py-2 text-left space-y-0.5 cursor-pointer transition-colors"
              >
                <span className="block text-[11.5px] font-semibold text-[var(--ink)]">
                  {isEn ? 'Connect Local Service' : '连接本机模型服务'}
                </span>
                <span className="block text-[10.5px] text-[var(--ink-secondary)] leading-snug">
                  {isEn
                    ? 'Use Ollama, LM Studio, or another local service with no API key required.'
                    : '直连 Ollama、LM Studio 或本地推理端点，免密钥可用。'}
                </span>
              </button>

              <button
                type="button"
                data-testid="quickstart-path-apikey"
                onClick={() => {
                  setFeedbackError(null);
                  setFeedbackSuccess(null);
                  if (modelStatus?.envDetected?.geminiApiKey) {
                    setActiveChannel('openai_compatible');
                    setPendingFocusTarget('openai-key');
                  } else {
                    setActiveChannel('google');
                    setGoogleMode('gemini_api');
                    setPendingFocusTarget('google-key');
                  }
                }}
                className="rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--accent)] px-2.5 py-2 text-left space-y-0.5 cursor-pointer transition-colors"
              >
                <span className="block text-[11.5px] font-semibold text-[var(--ink)]">
                  {isEn ? 'Enter Model API Key' : '填入模型密钥'}
                </span>
                <span className="block text-[10.5px] text-[var(--ink-secondary)] leading-snug">
                  {isEn
                    ? 'Paste a Gemini or OpenAI-compatible key to enable all analysis stages.'
                    : '填入 Gemini 或 OpenAI 兼容服务密钥，立即开启整理与推理。'}
                </span>
              </button>

              <button
                type="button"
                data-testid="quickstart-path-cli"
                onClick={() => {
                  if (onOpenPlugins || onOpenPluginConnect) {
                    (onOpenPlugins ?? onOpenPluginConnect)?.();
                    return;
                  }
                  const el = document.querySelector(
                    '[data-testid="host-cli-harnesses-panel"]',
                  );
                  if (el && 'scrollIntoView' in el) {
                    (el as HTMLElement).scrollIntoView({
                      behavior: 'smooth',
                      block: 'nearest',
                    });
                  }
                }}
                className="rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--accent)] px-2.5 py-2 text-left space-y-0.5 cursor-pointer transition-colors"
              >
                <span className="block text-[11.5px] font-semibold text-[var(--ink)]">
                  {isEn ? 'Sign In to Local Assistant' : '登录本地研究助手'}
                </span>
                <span className="block text-[10.5px] text-[var(--ink-secondary)] leading-snug">
                  {isEn
                    ? 'Reuse your Codex, Claude Code, Antigravity, or DeepSeek account on this device.'
                    : '连接本机已登录的 Codex、Claude Code、Antigravity 或 DeepSeek 账号。'}
                </span>
              </button>
            </div>
          </div>
        )}

      {/* Terminal CLI Harnesses & Local Document Parser Panel (visually separate from HTTP Local Deploy — B17) */}
      <div
        data-testid="host-cli-harnesses-panel"
        className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3 space-y-2.5 min-w-0"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <Terminal
              className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0"
              aria-hidden="true"
            />
            <span className="text-[12px] font-semibold text-[var(--ink)]">
              {isEn
                ? 'Terminal CLI Harnesses & Local Runtime'
                : '本机 CLI 助手与本地解析运行环境'}
            </span>
          </div>
          <button
            type="button"
            data-testid="refresh-local-runtime-btn"
            disabled={checkingRuntime}
            onClick={() => void handleRefreshLocalRuntime()}
            className="min-h-[26px] px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--accent-text)] inline-flex items-center gap-1 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
          >
            <RefreshCw
              className={`w-3 h-3 ${checkingRuntime ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>{isEn ? 'Refresh' : '刷新检测'}</span>
          </button>
        </div>

        <div className="grid grid-cols-1 gap-1.5">
          {cliHarnesses.map((harness) => {
            const isActive = activeCliHarnessId === harness.id;
            const isLocalDeploy = harness.id === 'pi';
            // B24: Never show green Ready if probe failed or not logged in!
            const effectiveReady = isLocalDeploy
              ? Boolean(
                  (harness.ready || localDeployStatus?.healthy) &&
                    !localDeployStatus?.error &&
                    !harness.probeError,
                )
              : Boolean(harness.ready && harness.loggedIn && !harness.probeError);
            const hasProbeError = Boolean(
              harness.probeError || (isLocalDeploy && localDeployStatus?.error),
            );

            const statusPillText = hasProbeError
              ? isEn
                ? 'Check Failed'
                : '检测失败'
              : effectiveReady
                ? isEn
                  ? 'Ready'
                  : '已就绪'
                : harness.loggedIn
                  ? isEn
                    ? 'Logged in'
                    : '已登录'
                  : harness.installed
                    ? isEn
                      ? 'Installed · Not signed in'
                      : '已安装 · 未登录'
                    : isLocalDeploy
                      ? isEn
                        ? 'HTTP Service'
                        : 'HTTP 服务'
                      : isEn
                        ? 'Not installed'
                        : '未安装';
            const localSubline = getCliHarnessHumanSubtitle(harness.id, isEn);
            const modelChanged = Boolean(
              harness.requestedModel &&
                harness.effectiveModel &&
                harness.requestedModel !== harness.effectiveModel,
            );
            return (
              <div
                key={harness.id}
                data-testid={`cli-harness-row-${harness.id}`}
                className={`rounded-[6px] border px-2.5 py-1.5 space-y-0.5 min-w-0 transition-colors ${
                  isActive
                    ? 'border-[var(--accent)] bg-[var(--accent-tint)]'
                    : 'border-[var(--border)] bg-[var(--surface)]'
                }`}
              >
                <div className="flex items-center justify-between gap-1.5 min-w-0">
                  <span className="text-[11.5px] font-semibold text-[var(--ink)] truncate">
                    {harness.displayName}
                  </span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {isActive ? (
                      <span className="px-1.5 py-0.5 rounded-[4px] border border-[var(--accent-border)] bg-[var(--accent-tint)] text-[var(--accent-text)] text-[10px] font-semibold">
                        {isEn ? 'Active' : '当前'}
                      </span>
                    ) : (
                      <button
                        type="button"
                        data-testid={`switch-cli-harness-${harness.id}`}
                        disabled={busyAction !== null}
                        onClick={() => void handleSwitchCliHarness(harness.id)}
                        className="px-2 py-0.5 rounded-[4px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[10px] font-medium text-[var(--ink-body)] cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
                      >
                        {busyAction === `switch-cli-${harness.id}`
                          ? isEn
                            ? 'Switching…'
                            : '切换中…'
                          : isEn
                            ? 'Use'
                            : '切换'}
                      </button>
                    )}
                    <span
                      className={`px-1.5 py-0.5 rounded-[4px] text-[10px] font-semibold ${
                        hasProbeError
                          ? 'bg-[var(--danger-tint)] border border-[var(--danger-border)] text-[var(--danger-text)]'
                          : effectiveReady
                            ? 'bg-[var(--success-tint)] border border-[var(--success-border)] text-[var(--success-text)]'
                            : harness.installed
                              ? 'bg-[var(--subtle)] border border-[var(--border)] text-[var(--tension-text)]'
                              : 'bg-[var(--subtle)] text-[var(--ink-secondary)]'
                      }`}
                    >
                      {statusPillText}
                    </span>
                  </div>
                </div>
                {localSubline && (
                  <p className="text-[10.5px] text-[var(--ink-secondary)] truncate">
                    {localSubline}
                  </p>
                )}
                {hasProbeError && (
                  <p className="text-[10.5px] text-[var(--danger-text)] break-words">
                    {harness.probeError || localDeployStatus?.error}
                  </p>
                )}
                {modelChanged && (
                  <p className="text-[10.5px] text-[var(--tension-text)]">
                    {isEn
                      ? `Requested ${harness.requestedModel} -> Effective ${harness.effectiveModel}`
                      : `请求模型 ${harness.requestedModel} -> 实际生效 ${harness.effectiveModel}`}
                    {harness.downgradeReason
                      ? ` (${harness.downgradeReason})`
                      : ''}
                  </p>
                )}
              </div>
            );
          })}
        </div>

        {(() => {
          const activeAcc = parserStatus?.activeAccelerator;
          const isHealthyAccelerator = Boolean(
            parserStatus?.healthy &&
              (parserStatus.mode === 'pp_structure_v3_docker' ||
                parserStatus.mode === 'pp_structure_v3_gpu' ||
                parserStatus.mode === 'pp_structure_v3_remote' ||
                parserStatus.mode === 'local_vlm_openai' ||
                parserStatus.mode === 'host_cli_vision'),
          );

          let activeParserLabel: string;
          if (
            isHealthyAccelerator &&
            (activeAcc === 'pp_structure_gpu' ||
              parserStatus?.mode === 'pp_structure_v3_gpu' ||
              (parserStatus?.mode === 'pp_structure_v3_docker' &&
                parserStatus?.device === 'gpu'))
          ) {
            activeParserLabel = 'PP-StructureV3 GPU';
          } else if (
            isHealthyAccelerator &&
            (activeAcc === 'pp_structure_remote' ||
              parserStatus?.mode === 'pp_structure_v3_remote')
          ) {
            activeParserLabel = 'PP-StructureV3 Remote';
          } else if (
            isHealthyAccelerator &&
            (activeAcc === 'local_vlm' ||
              parserStatus?.mode === 'local_vlm_openai')
          ) {
            activeParserLabel = isEn ? 'Local VLM' : '本机视觉模型';
          } else if (
            isHealthyAccelerator &&
            (activeAcc === 'host_cli_vision' ||
              parserStatus?.mode === 'host_cli_vision')
          ) {
            activeParserLabel = isEn ? 'Host CLI Vision' : '本机助手视觉';
          } else if (
            parserStatus?.mode === 'pp_structure_v3_docker' &&
            parserStatus.healthy
          ) {
            activeParserLabel = 'PP-StructureV3 Docker';
          } else {
            activeParserLabel = isEn ? 'Built-in Local' : '内置本地解析';
          }

          const hwDetailParts: string[] = [];
          if (parserStatus?.gpuName) {
            hwDetailParts.push(parserStatus.gpuName);
          } else if (parserStatus?.device === 'gpu') {
            hwDetailParts.push('GPU');
          }
          if (isHealthyAccelerator && parserStatus?.recommendedBatchSize) {
            const concSuffix =
              parserStatus.maxConcurrency && parserStatus.maxConcurrency > 1
                ? `×${parserStatus.maxConcurrency}`
                : '';
            hwDetailParts.push(
              `batch ${parserStatus.recommendedBatchSize}${concSuffix}`,
            );
          }
          const hwDetail = hwDetailParts.join(' · ');
          const channels = parserStatus?.channels;

          return (
            <>
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <div
                  data-testid="local-parser-status-badge"
                  className="inline-flex flex-wrap items-center gap-1.5 px-2.5 py-1 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] text-[11px]"
                >
                  <FileText
                    className="w-3 h-3 text-[var(--accent-text)] shrink-0"
                    aria-hidden="true"
                  />
                  <span className="font-medium text-[var(--ink)]">
                    {isEn ? 'Local Document Parser:' : '本地文档解析：'}
                  </span>
                  <span
                    className={`font-semibold ${
                      isHealthyAccelerator
                        ? 'text-[var(--success-text)]'
                        : 'text-[var(--ink-body)]'
                    }`}
                  >
                    {activeParserLabel}
                  </span>
                  {hwDetail && (
                    <span
                      data-testid="local-parser-hardware-pill"
                      className="text-[10px] text-[var(--ink-secondary)] tabular-nums"
                    >
                      ({hwDetail})
                    </span>
                  )}
                </div>

                <div
                  data-testid="local-embedding-fallback-badge"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] text-[11px]"
                >
                  <Cpu
                    className="w-3 h-3 text-[var(--success-text)] shrink-0"
                    aria-hidden="true"
                  />
                  <span className="font-medium text-[var(--ink)]">
                    {isEn ? 'Local Semantic Search' : '本地语义向量检索'}
                  </span>
                  <span className="text-[10.5px] text-[var(--ink-secondary)]">
                    {localEmbeddingEnabled
                      ? isEn
                        ? 'Built-in · Works offline'
                        : '内置免配置 · 离线可用'
                      : isEn
                        ? 'Disabled'
                        : '已停用'}
                  </span>
                </div>
              </div>

              {parserStatus?.probeError && (
                <p className="text-[10.5px] text-[var(--danger-text)]">
                  {parserStatus.probeError}
                </p>
              )}

              {channels && (
                <div
                  data-testid="parser-acceleration-channels"
                  className="flex flex-wrap items-center gap-1.5 pt-1 text-[10.5px]"
                >
                  <span className="text-[var(--ink-secondary)] font-medium">
                    {isEn ? 'Acceleration Channels:' : '加速通道：'}
                  </span>

                  {channels.ppStructure && (
                    <span
                      data-testid="parser-channel-pp-structure"
                      title={channels.ppStructure.statusText}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[5px] border ${
                        channels.ppStructure.healthy
                          ? 'border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]'
                          : 'border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)]'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`w-1.5 h-1.5 rounded-full ${
                          channels.ppStructure.healthy
                            ? 'bg-[var(--success)]'
                            : channels.ppStructure.reachable
                              ? 'bg-[var(--tension)]'
                              : 'bg-[var(--ink-faint)]'
                        }`}
                      />
                      <span>
                        {channels.ppStructure.isRemote
                          ? 'PP-Structure Remote'
                          : channels.ppStructure.device === 'gpu'
                            ? 'PP-Structure GPU'
                            : 'PP-Structure Docker'}
                      </span>
                    </span>
                  )}

                  {channels.localVlm && (
                    <span
                      data-testid="parser-channel-local-vlm"
                      title={channels.localVlm.statusText}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[5px] border ${
                        channels.localVlm.healthy
                          ? 'border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]'
                          : 'border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)]'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`w-1.5 h-1.5 rounded-full ${
                          channels.localVlm.healthy
                            ? 'bg-[var(--success)]'
                            : channels.localVlm.configured
                              ? 'bg-[var(--tension)]'
                              : 'bg-[var(--ink-faint)]'
                        }`}
                      />
                      <span>
                        {channels.localVlm.healthy && channels.localVlm.model
                          ? `Local VLM (${channels.localVlm.model})`
                          : 'Local VLM'}
                      </span>
                    </span>
                  )}

                  {channels.hostCliVision && (
                    <span
                      data-testid="parser-channel-host-cli-vision"
                      title={channels.hostCliVision.statusText}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[5px] border ${
                        channels.hostCliVision.ready
                          ? 'border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]'
                          : 'border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)]'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`w-1.5 h-1.5 rounded-full ${
                          channels.hostCliVision.ready
                            ? 'bg-[var(--success)]'
                            : 'bg-[var(--ink-faint)]'
                        }`}
                      />
                      <span>
                        {channels.hostCliVision.ready &&
                        channels.hostCliVision.selectedHarness
                          ? `CLI Vision (${getCliHarnessCompactLabel(channels.hostCliVision.selectedHarness, locale)})`
                          : 'CLI Vision'}
                      </span>
                    </span>
                  )}

                  {channels.builtin && (
                    <span
                      data-testid="parser-channel-builtin"
                      title={channels.builtin.statusText}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)]"
                    >
                      <span
                        aria-hidden="true"
                        className="w-1.5 h-1.5 rounded-full bg-[var(--success)]"
                      />
                      <span>{isEn ? 'Built-in Fallback' : '内置保底'}</span>
                    </span>
                  )}
                </div>
              )}
            </>
          );
        })()}
      </div>

      {/* Dedicated HTTP Local Deploy Panel (visually separated from terminal CLIs — B17) */}
      <form
        onSubmit={(e) => void handleSaveLocalDeploy(e, false)}
        data-testid="local-deploy-config-panel"
        className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-3.5 space-y-2.5 min-w-0"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <Cpu
                className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0"
                aria-hidden="true"
              />
              <span className="text-[12px] font-semibold text-[var(--ink)]">
                {isEn
                  ? 'Local HTTP Inference · Local Deploy'
                  : '本机 HTTP 推理服务 · 本地部署'}
              </span>
              <span
                data-testid="local-deploy-service-subtitle"
                className="text-[11px] text-[var(--ink-secondary)] truncate"
              >
                · {localDeployStatus?.serviceName || 'Kapitsa'} ·{' '}
                {localDeployStatus?.error
                  ? isEn
                    ? 'Probe Error'
                    : '探测异常'
                  : localDeployStatus?.healthy
                    ? isEn
                      ? 'Online'
                      : '在线'
                    : localDeployStatus?.probeState === 'timeout'
                      ? isEn
                        ? 'Timeout'
                        : '响应超时'
                      : isEn
                        ? 'Offline / Ready to test'
                        : '待检测'}
              </span>
            </div>
            <p className="text-[10.5px] text-[var(--ink-secondary)] mt-0.5">
              {isEn
                ? 'Connect local OpenAI-compatible HTTP endpoints (Kapitsa, vLLM-MLX, Ollama, LM Studio) — no terminal CLI binary required.'
                : '直连本机 OpenAI 兼容 HTTP 推理端口（Kapitsa / vLLM-MLX / Ollama / LM Studio），无需终端 CLI，API Key 可留空。'}
            </p>
            {(localDeployStatus?.error ||
              modelStatus?.probeDiagnostics?.localDeployError) && (
              <p
                data-testid="local-deploy-probe-error"
                className="text-[10.5px] text-[var(--danger-text)] mt-0.5 break-words"
              >
                {localDeployStatus?.error ||
                  modelStatus?.probeDiagnostics?.localDeployError}
              </p>
            )}
          </div>
          {localDeployStatus?.autoDetectedBaseUrl &&
            localDeployStatus.autoDetectedBaseUrl !== localBaseUrl.trim() && (
              <button
                type="button"
                data-testid="local-deploy-use-detected-btn"
                onClick={() => {
                  invalidateLocalTest();
                  if (localDeployStatus.autoDetectedBaseUrl) {
                    handleLocalBaseUrlChange(
                      localDeployStatus.autoDetectedBaseUrl,
                    );
                  }
                  if (localDeployStatus.autoDetectedModel) {
                    setLocalModel(localDeployStatus.autoDetectedModel);
                  }
                }}
                className="h-6 px-2 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[10.5px] font-medium text-[var(--accent-text)] cursor-pointer shrink-0 transition-colors"
              >
                {isEn
                  ? `Use detected (${localDeployStatus.autoDetectedBaseUrl})`
                  : '填入本机检测地址'}
              </button>
            )}
        </div>

        {/* Base URL + Presets */}
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="fn-local-deploy-base-url"
              className="text-[11px] font-medium text-[var(--ink)]"
            >
              Base URL
            </label>
            <button
              type="button"
              data-testid="local-deploy-reset-url-btn"
              onClick={() =>
                handleLocalBaseUrlChange(DEFAULT_LOCAL_DEPLOY_BASE_URL)
              }
              className="text-[10.5px] text-[var(--accent-text)] hover:underline cursor-pointer"
            >
              {isEn ? 'Default URL' : '默认地址'}
            </button>
          </div>
          <input
            ref={localUrlInputRef}
            id="fn-local-deploy-base-url"
            data-testid="local-deploy-base-url-input"
            type="text"
            value={localBaseUrl}
            placeholder={DEFAULT_LOCAL_DEPLOY_BASE_URL}
            onChange={(e) => handleLocalBaseUrlChange(e.target.value)}
            className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]"
          />
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            {(
              [
                { label: 'Kapitsa :8000', url: 'http://127.0.0.1:8000/v1' },
                { label: 'Kapitsa :18012', url: 'http://127.0.0.1:18012/v1' },
                { label: 'Ollama :11434', url: 'http://127.0.0.1:11434/v1' },
                { label: 'LM Studio :1234', url: 'http://127.0.0.1:1234/v1' },
              ] as const
            ).map((preset) => (
              <button
                key={preset.url}
                type="button"
                onClick={() => handleLocalBaseUrlChange(preset.url)}
                className={`h-5 px-1.5 rounded-[4px] border text-[10px] tabular-nums cursor-pointer transition-colors ${
                  localBaseUrl.trim() === preset.url
                    ? 'border-[var(--accent)] bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold'
                    : 'border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)] hover:text-[var(--ink)]'
                }`}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>

        {/* API Key (Optional) + Timeout (s) — stacked cleanly for 1024px narrow Sidekick Dock */}
        <div className="space-y-2 min-w-0">
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
              <label
                htmlFor="fn-local-deploy-api-key"
                className="text-[11px] font-medium text-[var(--ink)] whitespace-nowrap"
              >
                {isEn ? 'API Key (Optional)' : 'API Key（可选）'}
              </label>
              {localHasAnySavedKey && savedLocalProvider?.id && (
                <div className="inline-flex items-center gap-1.5 shrink-0">
                  <span
                    data-testid="local-deploy-key-saved-badge"
                    className={`text-[10px] font-medium whitespace-nowrap ${
                      localHasApiKey
                        ? 'text-[var(--success-text)]'
                        : 'text-[var(--ink-secondary)]'
                    }`}
                  >
                    {localHasApiKey
                      ? isEn
                        ? 'Saved'
                        : '已安全保存'
                      : isEn
                        ? 'Saved on prior URL (not sent)'
                        : '旧地址已存密钥（当前不发送）'}
                  </span>
                  <button
                    type="button"
                    data-testid="local-deploy-clear-key-btn"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void handleClearProviderCredential(
                        savedLocalProvider.id,
                        'local',
                      )
                    }
                    className="text-[10px] text-[var(--danger-text)] hover:underline cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    {isEn ? 'Clear' : '清空密钥'}
                  </button>
                </div>
              )}
            </div>
            <input
              id="fn-local-deploy-api-key"
              data-testid="local-deploy-api-key-input"
              type="password"
              autoComplete="off"
              value={localApiKey}
              placeholder={
                localHasApiKey
                  ? isEn
                    ? 'Saved for this origin (leave blank to keep, or enter new key)'
                    : '已安全保存（留空保持不变，或输入新密钥）'
                  : isEn
                    ? 'Leave blank to connect without a key (optional)'
                    : '留空即可直接连接（可选）'
              }
              onChange={(e) => {
                localDraftDirtyRef.current = true;
                invalidateLocalTest();
                setLocalApiKey(e.target.value);
              }}
              className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
            <label
              htmlFor="fn-local-deploy-timeout"
              className="text-[11px] font-medium text-[var(--ink)] whitespace-nowrap"
            >
              {isEn ? 'Timeout (s)' : '超时时间（秒）'}
            </label>
            <div className="inline-flex items-center gap-1.5 shrink-0">
              <input
                id="fn-local-deploy-timeout"
                data-testid="local-deploy-timeout-input"
                type="number"
                min={5}
                max={600}
                step={1}
                value={localTimeoutSec}
                onChange={(e) => {
                  localDraftDirtyRef.current = true;
                  invalidateLocalTest();
                  setLocalTimeoutSec(e.target.value);
                }}
                className="w-24 h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 tabular-nums focus:outline-none focus:border-[var(--accent)]"
              />
              <span className="text-[10.5px] text-[var(--ink-secondary)] whitespace-nowrap">
                {isEn ? 'sec (5–600)' : '秒（5–600）'}
              </span>
            </div>
          </div>
        </div>

        {/* Default Model + Detected Models */}
        <div className="space-y-1">
          <label
            htmlFor="fn-local-deploy-model"
            className="text-[11px] font-medium text-[var(--ink)] block"
          >
            {isEn ? 'Model (Optional / Auto-detected)' : '模型（可选 / 自动检测）'}
          </label>
          <input
            id="fn-local-deploy-model"
            data-testid="local-deploy-model-input"
            type="text"
            value={localModel}
            placeholder={
              localDetectedModels[0] ||
              localDeployStatus?.defaultModel ||
              (isEn ? 'Auto-detect or enter model ID' : '留空自动选用检测到的首个模型')
            }
            onChange={(e) => {
              localDraftDirtyRef.current = true;
              invalidateLocalTest();
              setLocalModel(e.target.value);
            }}
            className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]"
          />
          {localDetectedModels.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 pt-0.5">
              {localDetectedModels.slice(0, 6).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => {
                    localDraftDirtyRef.current = true;
                    invalidateLocalTest();
                    setLocalModel(m);
                  }}
                  className={`h-5 px-1.5 rounded-[4px] border text-[10px] tabular-nums cursor-pointer transition-colors ${
                    localModel.trim() === m
                      ? 'border-[var(--accent)] bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold'
                      : 'border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)] hover:text-[var(--ink)]'
                  }`}
                >
                  {m}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Action Row: Test Connection + Save & Enable (+ Draft fallback when unverified/failed) */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <button
            type="button"
            data-testid="engine-test-connection-btn"
            disabled={busyAction !== null}
            onClick={() => void handleTestLocalDeploy()}
            className="h-8 px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-semibold text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
          >
            {busyAction === 'test-local-deploy' ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>
              {busyAction === 'test-local-deploy'
                ? isEn
                  ? 'Testing…'
                  : '测试中…'
                : isEn
                  ? 'Test Connection'
                  : '测试连接'}
            </span>
          </button>

          <div className="flex flex-wrap items-center gap-1.5">
            {!localVerifiedForCurrentSnapshot && (
              <button
                type="button"
                data-testid="local-deploy-save-draft-btn"
                disabled={busyAction !== null}
                onClick={() => void handleSaveLocalDeploy(undefined, true)}
                className="h-8 px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--ink-body)] cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
              >
                {isEn ? 'Save as Unverified Draft' : '保存为未验证草稿'}
              </button>
            )}
            <button
              type="submit"
              data-testid="local-deploy-save-btn"
              disabled={busyAction !== null || !localVerifiedForCurrentSnapshot}
              className="h-8 px-3.5 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              {busyAction === 'save-local-deploy' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Check className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>{isEn ? 'Save & Enable' : '保存并启用'}</span>
            </button>
          </div>
        </div>

        {renderUnverifiedDraftNotice('local', savedLocalProvider)}

        {/* Immediate Live Probe Result Banner + 3-Stage Badges (strictly guarded by snapshot match) */}
        {localTestResult &&
          localTestResult.snapshotKey === currentLocalSnapshotKey &&
          (() => {
            const res = localTestResult.res;
            const diag = formatLocalDeployTestDiagnostic(
              res,
              isEn,
              localDeployStatus?.serviceName,
            );
            const isPassing = Boolean(res.ok && !res.modelMismatch);
            return (
              <div
                role="status"
                data-testid="local-deploy-test-result"
                data-error-kind={diag.errorKind}
                className={`rounded-[6px] border px-2.5 py-2 text-[11px] space-y-1 ${
                  isPassing
                    ? 'border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]'
                    : 'border-[var(--danger-border)] bg-[var(--danger-tint)] text-[var(--danger-text)]'
                }`}
              >
                <div className="flex items-center gap-1.5 font-semibold">
                  {isPassing ? (
                    <CheckCircle2
                      className="w-3.5 h-3.5 shrink-0"
                      aria-hidden="true"
                    />
                  ) : (
                    <AlertTriangle
                      className="w-3.5 h-3.5 shrink-0"
                      aria-hidden="true"
                    />
                  )}
                  <span>{diag.title}</span>
                </div>
                <p className="text-[10.5px] text-[var(--ink-body)] break-words">
                  {diag.detail}
                </p>
                {renderThreeStageBadges(res, 'local-deploy')}
              </div>
            );
          })()}
      </form>

      {/* Section 2: Collapsible "按任务选模型 / Models by Task" (B01, B13, B18, B19) */}
      <details
        open={Boolean(requiredSlot)}
        data-testid="advanced-model-routing-disclosure"
        className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] px-3 py-2"
      >
        <summary className="cursor-pointer select-none text-[11.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] flex items-center justify-between gap-2">
          <span>{isEn ? 'Models by Task' : '按任务选模型'}</span>
          <span className="text-[10.5px] tabular-nums text-[var(--ink-secondary)]">
            {isEn ? '4 tasks' : '4 项任务'}
          </span>
        </summary>
        <div className="space-y-3 pt-2.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {ALL_TASK_MODEL_SLOTS.map((slot) => {
              const meta = SLOT_META[slot];
              const binding = modelStatus?.slots?.[slot];
              const isConfigured = Boolean(binding?.configured);
              const isHighlighted = requiredSlot === slot;
              const draft = slotDrafts[slot];
              const slotTitle = isEn ? meta.enTitle : meta.title;
              const slotDesc = isEn ? meta.enDescription : meta.description;
              const showBindingSelects =
                providers.length > 0 || slot === 'embedding';

              return (
                <div
                  key={slot}
                  data-testid={`model-slot-${slot}`}
                  className={`rounded-[6px] border p-2.5 space-y-1.5 bg-[var(--surface)] ${
                    isHighlighted
                      ? 'border-[var(--tension)] ring-1 ring-[var(--tension)]/25'
                      : 'border-[var(--border)]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="inline-flex items-center gap-1.5 min-w-0">
                      <span
                        aria-hidden="true"
                        className={`w-2 h-2 rounded-full shrink-0 ${
                          isConfigured
                            ? 'bg-[var(--success)]'
                            : 'bg-[var(--tension)]'
                        }`}
                      />
                      <span className="text-[12px] font-semibold text-[var(--ink)] truncate">
                        {slotTitle}
                      </span>
                    </span>
                    <span className="text-[10.5px] text-[var(--ink-secondary)] shrink-0">
                      {isConfigured
                        ? isEn
                          ? 'Configured'
                          : '已配置'
                        : isEn
                          ? 'Optional'
                          : '可选'}
                    </span>
                  </div>

                  <p className="text-[11px] text-[var(--ink-secondary)] leading-snug">
                    {formatSlotBindingSummary(binding, slotDesc, isEn)}
                  </p>

                  {showBindingSelects && (
                    <div className="grid grid-cols-2 gap-1.5 pt-0.5">
                      <select
                        id={`fn-slot-provider-${slot}`}
                        data-testid={`slot-provider-select-${slot}`}
                        aria-label={
                          isEn
                            ? `${meta.enTitle} provider`
                            : `${meta.zhTitle} 模型接口`
                        }
                        value={draft.providerId}
                        onChange={(e) => {
                          const nextPid = e.target.value;
                          const nextMode: SlotBindingMode =
                            nextPid === '__disabled__'
                              ? 'disabled'
                              : nextPid === '__auto__' || nextPid === ''
                                ? 'auto'
                                : 'explicit';
                          setSlotDrafts((prev) => ({
                            ...prev,
                            [slot]: {
                              mode: nextMode,
                              providerId: nextPid,
                              modelId:
                                nextMode === 'explicit'
                                  ? prev[slot].modelId || meta.suggestedModel
                                  : '',
                            },
                          }));
                        }}
                        className="h-7 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] text-[var(--ink)] min-w-0"
                      >
                        {slot === 'embedding' ? (
                          <>
                            <option value="__auto__">
                              {isEn
                                ? 'Auto · Offline Keyword Similarity'
                                : '自动 · 离线关键词相似度'}
                            </option>
                            <option value="__disabled__">
                              {isEn ? 'Disabled (Unbound)' : '停用（不绑定）'}
                            </option>
                          </>
                        ) : (
                          <>
                            <option value="">
                              {isEn ? 'Auto routing' : '自动选路'}
                            </option>
                            <option value="__disabled__">
                              {isEn ? 'Disabled (Unbound)' : '停用（不绑定）'}
                            </option>
                          </>
                        )}
                        {providers.map((p) => {
                          const eligible = isProviderEligibleForSlot(p, slot);
                          return (
                            <option
                              key={p.id}
                              value={p.id}
                              disabled={!eligible}
                            >
                              {eligible
                                ? p.label
                                : isEn
                                  ? `${p.label} (Unavailable · Text only)`
                                  : `${p.label}（不可用 · 仅限文本）`}
                            </option>
                          );
                        })}
                      </select>
                      <input
                        id={`fn-slot-model-${slot}`}
                        type="text"
                        aria-label={
                          isEn
                            ? `${meta.enTitle} model ID`
                            : `${meta.zhTitle} 模型 ID`
                        }
                        disabled={draft.mode !== 'explicit'}
                        value={draft.mode === 'explicit' ? draft.modelId : ''}
                        placeholder={
                          draft.mode === 'explicit'
                            ? meta.suggestedModel
                            : isEn
                              ? 'Automatic'
                              : '自动'
                        }
                        onChange={(e) =>
                          setSlotDrafts((prev) => ({
                            ...prev,
                            [slot]: {
                              ...prev[slot],
                              modelId: e.target.value,
                            },
                          }))
                        }
                        className="h-7 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed focus:outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="flex justify-end">
            <button
              type="button"
              data-testid="save-slot-bindings-btn"
              disabled={busyAction !== null}
              onClick={() => void handleSaveSlotBindings()}
              className="min-h-[28px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-semibold text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
            >
              {busyAction === 'save-bindings' ? (
                <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
              ) : (
                <Check className="w-3 h-3" aria-hidden="true" />
              )}
              <span>{isEn ? 'Save Task Bindings' : '保存研究环节绑定'}</span>
            </button>
          </div>

          {/* Saved Providers Management with Safe Delete & Affected-Tasks Preview (B19) */}
          {providers.length > 0 && (
            <div
              data-testid="saved-providers-list"
              className="pt-2 border-t border-[var(--border)] space-y-1.5"
            >
              <span className="block text-[11px] font-semibold text-[var(--ink-secondary)]">
                {isEn ? 'Saved Services' : '已保存的模型服务'}
              </span>
              <div className="space-y-1.5">
                {providers.map((p) => {
                  const affected = computeProviderAffectedSlots(
                    modelStatus,
                    p.id,
                  );
                  const isConfirming = confirmDeleteProviderId === p.id;
                  return (
                    <div
                      key={p.id}
                      data-testid={`saved-provider-row-${p.id}`}
                      className="rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 space-y-1.5 text-[11px]"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-1.5">
                            <span className="font-semibold text-[var(--ink)] truncate">
                              {p.label}
                            </span>
                            {p.hasApiKey && p.maskedApiKey && (
                              <span className="text-[10px] text-[var(--ink-secondary)] tabular-nums">
                                {p.maskedApiKey}
                              </span>
                            )}
                            {p.lastTestOk === true && (
                              <span className="text-[10px] text-[var(--success-text)]">
                                {isEn ? 'Verified' : '已验证'}
                              </span>
                            )}
                            {p.enabled === false && (
                              <span className="text-[10px] text-[var(--tension-text)]">
                                {isEn ? 'Draft' : '草稿'}
                              </span>
                            )}
                            {p.hasUnverifiedDraft && (
                              <span className="text-[10px] text-[var(--tension-text)]">
                                {isEn ? 'Has unverified draft' : '含未验证草稿'}
                              </span>
                            )}
                          </div>
                          {p.baseUrl && (
                            <p className="text-[10px] text-[var(--ink-secondary)] truncate tabular-nums">
                              {p.baseUrl}
                            </p>
                          )}
                        </div>
                        <button
                          type="button"
                          data-testid={`delete-provider-btn-${p.id}`}
                          disabled={busyAction !== null}
                          onClick={() =>
                            setConfirmDeleteProviderId(
                              isConfirming ? null : p.id,
                            )
                          }
                          className="px-2 py-1 rounded-[6px] border border-[var(--border)] hover:border-[var(--danger)] text-[10.5px] text-[var(--danger-text)] inline-flex items-center gap-1 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed"
                        >
                          <Trash2 className="w-3 h-3" aria-hidden="true" />
                          <span>{isEn ? 'Delete' : '删除'}</span>
                        </button>
                      </div>

                      {isConfirming && (
                        <div
                          data-testid={`delete-provider-confirm-${p.id}`}
                          className="rounded-[5px] border border-[var(--danger-border)] bg-[var(--danger-tint)] p-2 space-y-1.5"
                        >
                          <p className="text-[10.5px] text-[var(--ink-body)]">
                            {affected.length > 0
                              ? isEn
                                ? `Deleting this service will unbind: ${affected.map((s) => SLOT_META[s].enTitle).join(', ')}.`
                                : `删除后将清除以下任务的绑定：${affected.map((s) => SLOT_META[s].zhTitle).join('、')}。`
                              : isEn
                                ? 'No active tasks currently use this service.'
                                : '当前无活跃任务绑定此服务。'}
                          </p>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              data-testid={`confirm-delete-provider-${p.id}`}
                              disabled={busyAction !== null}
                              onClick={() =>
                                void handleConfirmDeleteProvider(p.id)
                              }
                              className="px-2.5 py-1 rounded-[6px] bg-[var(--danger)] text-[var(--accent-ink)] text-[10.5px] font-semibold cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed"
                            >
                              {isEn ? 'Confirm Delete' : '确认删除'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteProviderId(null)}
                              className="px-2 py-1 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] text-[10.5px] text-[var(--ink-secondary)] cursor-pointer"
                            >
                              {isEn ? 'Cancel' : '取消'}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </details>

      {/* Model API Channels */}
      <div className="space-y-3 pt-2 border-t border-[var(--border)]">
        <div
          role="tablist"
          aria-label={isEn ? 'Model API channels' : '模型接口通道'}
          className="inline-flex flex-wrap items-center gap-1 p-1 rounded-[8px] bg-[var(--subtle)] border border-[var(--border)]"
        >
          {(
            [
              { id: 'google', label: 'Google Gemini', legacyCli: false },
              {
                id: 'openai_compatible',
                label: isEn ? 'OpenAI-Compatible' : 'OpenAI 兼容接口',
                legacyCli: false,
              },
              { id: 'codex_cli', label: 'OpenAI Codex CLI', legacyCli: true },
              {
                id: 'antigravity_acp',
                label: 'Antigravity CLI (ACP)',
                legacyCli: true,
              },
            ] as const
          ).map((tab) => {
            const active = activeChannel === tab.id;
            const hideCliTab =
              tab.legacyCli &&
              activeChannel !== 'codex_cli' &&
              activeChannel !== 'antigravity_acp';
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                aria-hidden={hideCliTab || undefined}
                tabIndex={hideCliTab ? -1 : 0}
                data-testid={`setup-channel-tab-${tab.id}`}
                onClick={() => handleSwitchChannel(tab.id)}
                className={
                  hideCliTab
                    ? 'hidden'
                    : `min-h-[28px] px-3 rounded-[6px] text-[12px] transition-colors cursor-pointer ${
                        active
                          ? 'bg-[var(--surface)] text-[var(--ink)] font-semibold shadow-xs'
                          : 'text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
                      }`
                }
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Channel 1: Google Official (gemini_api + vertex_adc) */}
        <form
          onSubmit={(e) => void handleSaveGoogle(e, false)}
          data-testid="channel-panel-google"
          aria-hidden={activeChannel !== 'google'}
          className={activeChannel === 'google' ? 'space-y-3' : 'hidden'}
        >
          {/* B28: Concise collapsible compliance note */}
          <details className="text-[11.5px] text-[var(--ink-secondary)]">
            <summary className="cursor-pointer select-none hover:text-[var(--ink)]">
              {isEn
                ? 'Official Endpoint Notes (AI Studio Key / Vertex AI ADC)'
                : '官方接口说明（AI Studio Key / Vertex AI ADC）'}
            </summary>
            <div
              role="note"
              data-testid="google-agy-compliance-warning"
              className="mt-2 rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-2.5 space-y-1 text-[11px]"
            >
              <div className="flex items-center gap-1.5 font-semibold text-[var(--ink)]">
                <ShieldAlert
                  className="w-3.5 h-3.5 shrink-0 text-[var(--tension-text)]"
                  aria-hidden="true"
                />
                <span>{compliance.headline}</span>
              </div>
              <p className="text-[var(--ink-body)] leading-relaxed">
                {compliance.prohibitedChannelWarning}
              </p>
              {(!/clause\s*6/i.test(compliance.prohibitedChannelWarning) ||
                !/\bagy\b/i.test(compliance.prohibitedChannelWarning)) && (
                <p className="text-[var(--ink-body)] leading-relaxed">
                  {isEn ? (
                    <>
                      Consumer Google One AI Pro / AI Ultra uses a closed{' '}
                      <code>agy</code> OAuth flow; third-party wrapping violates
                      Clause 6 Terms of Service (risk of account suspension).
                    </>
                  ) : (
                    <>
                      个人版 Google One AI Pro / AI Ultra 使用封闭的{' '}
                      <code>agy</code> OAuth 流程；第三方包裹调用违反 Clause 6 服务条款（存在账号封禁风险）。
                    </>
                  )}
                </p>
              )}
              <p className="text-[10.5px] text-[var(--ink-secondary)]">
                {isEn ? 'Compliant channels: ' : '合规接入方式：'}
                {compliance.recommendedChannels.join(' · ')}
              </p>
            </div>
          </details>

          <div className="inline-flex items-center gap-1 p-0.5 rounded-[6px] border border-[var(--border)] bg-[var(--subtle)] text-[11.5px]">
            <button
              type="button"
              data-testid="google-mode-gemini-btn"
              onClick={() => {
                invalidateChannelTest();
                setGoogleMode('gemini_api');
                setFeedbackError(null);
              }}
              className={`px-2.5 py-1 rounded-[5px] cursor-pointer transition-colors ${
                googleMode === 'gemini_api'
                  ? 'bg-[var(--surface)] text-[var(--ink)] font-semibold shadow-xs'
                  : 'text-[var(--ink-secondary)] hover:text-[var(--ink)]'
              }`}
            >
              AI Studio API Key
            </button>
            <button
              type="button"
              data-testid="google-mode-vertex-btn"
              onClick={() => {
                invalidateChannelTest();
                setGoogleMode('vertex_adc');
                setFeedbackError(null);
              }}
              className={`px-2.5 py-1 rounded-[5px] cursor-pointer transition-colors ${
                googleMode === 'vertex_adc'
                  ? 'bg-[var(--surface)] text-[var(--ink)] font-semibold shadow-xs'
                  : 'text-[var(--ink-secondary)] hover:text-[var(--ink)]'
              }`}
            >
              Vertex AI ADC / Cloud Credits
            </button>
          </div>

          {googleMode === 'gemini_api' ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div className="sm:col-span-2">
                {modelStatus?.envDetected?.geminiApiKey ? (
                  <div
                    data-testid="env-gemini-detected-banner"
                    className="h-8 rounded-[6px] border border-[var(--success-border)] bg-[var(--success-tint)] px-2.5 flex items-center gap-1.5 text-[11.5px] text-[var(--success-text)] font-medium"
                  >
                    <CheckCircle2
                      className="w-3.5 h-3.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span>
                      {isEn
                        ? 'Google AI Studio server key is active automatically (no key entry needed)'
                        : 'Google AI Studio 服务端密钥已自动启用（无需手动填写 API Key）'}
                    </span>
                  </div>
                ) : (
                  <>
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <label
                        htmlFor="fn-google-api-key"
                        className="block text-[11px] font-medium text-[var(--ink-secondary)]"
                      >
                        Google AI Studio API Key{' '}
                        <span className="font-normal text-[var(--ink-faint)]">
                          {isEn
                            ? '(Optional · No API Key Required with Host CLI + Local Docker Parser)'
                            : '（可选 · 本机 CLI + 本地 Docker 解析器无需付费 API Key）'}
                        </span>
                      </label>
                      {savedGoogleProvider?.hasApiKey && (
                        <div className="inline-flex items-center gap-1.5">
                          <span className="text-[10px] text-[var(--success-text)] font-medium">
                            {isEn ? 'Saved' : '已安全保存'}
                          </span>
                          <button
                            type="button"
                            data-testid="google-clear-key-btn"
                            disabled={busyAction !== null}
                            onClick={() =>
                              void handleClearProviderCredential(
                                savedGoogleProvider.id,
                                'google',
                              )
                            }
                            className="text-[10px] text-[var(--danger-text)] hover:underline cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed"
                          >
                            {isEn ? 'Clear' : '清空密钥'}
                          </button>
                        </div>
                      )}
                    </div>
                    <input
                      ref={googleKeyInputRef}
                      id="fn-google-api-key"
                      data-testid="google-api-key-input"
                      type="password"
                      value={geminiApiKey}
                      onChange={(e) => {
                        googleFormTouchedRef.current = true;
                        invalidateChannelTest();
                        setGeminiApiKey(e.target.value);
                      }}
                      placeholder="AIza..."
                      className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                    />
                  </>
                )}
              </div>
              <div>
                <label
                  htmlFor="fn-google-chat-model"
                  className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
                >
                  {isEn
                    ? 'Multimodal & Fast Extraction Model'
                    : '多模态与快速抽取模型'}
                </label>
                <input
                  id="fn-google-chat-model"
                  type="text"
                  value={geminiChatModel}
                  onChange={(e) => {
                    googleFormTouchedRef.current = true;
                    invalidateChannelTest();
                    setGeminiChatModel(e.target.value);
                  }}
                  className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label
                  htmlFor="fn-google-deep-model"
                  className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
                >
                  {isEn
                    ? 'Deep Reasoning & Embedding Models'
                    : '深度推理与向量模型'}
                </label>
                <div className="grid grid-cols-2 gap-1.5">
                  <input
                    id="fn-google-deep-model"
                    type="text"
                    value={geminiDeepModel}
                    onChange={(e) => {
                      googleFormTouchedRef.current = true;
                      invalidateChannelTest();
                      setGeminiDeepModel(e.target.value);
                    }}
                    aria-label={
                      isEn
                        ? 'Gemini deep reasoning model'
                        : 'Gemini 深度推理模型'
                    }
                    className="h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]"
                  />
                  <input
                    id="fn-google-embed-model"
                    type="text"
                    value={geminiEmbedModel}
                    onChange={(e) => {
                      googleFormTouchedRef.current = true;
                      invalidateChannelTest();
                      setGeminiEmbedModel(e.target.value);
                    }}
                    aria-label={
                      isEn
                        ? 'Gemini vector embedding model'
                        : 'Gemini 向量嵌入模型'
                    }
                    className="h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]"
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label
                  htmlFor="fn-vertex-project"
                  className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
                >
                  {isEn ? 'GCP Project ID ' : 'GCP 项目 ID '}
                  {modelStatus?.envDetected?.vertexAdc
                    ? isEn
                      ? '(Local ADC detected)'
                      : '（已检测到本机 ADC）'
                    : ''}
                </label>
                <input
                  id="fn-vertex-project"
                  data-testid="vertex-project-input"
                  type="text"
                  value={vertexProject}
                  onChange={(e) => {
                    googleFormTouchedRef.current = true;
                    invalidateChannelTest();
                    setVertexProject(e.target.value);
                  }}
                  placeholder="my-research-gcp-project"
                  className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label
                  htmlFor="fn-vertex-location"
                  className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
                >
                  {isEn ? 'Vertex Region' : 'Vertex 区域'}
                </label>
                <input
                  id="fn-vertex-location"
                  data-testid="vertex-location-input"
                  type="text"
                  value={vertexLocation}
                  onChange={(e) => {
                    googleFormTouchedRef.current = true;
                    invalidateChannelTest();
                    setVertexLocation(e.target.value);
                  }}
                  placeholder="us-central1"
                  className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
              {/* B09: Explicit Vertex model fields */}
              <div>
                <label
                  htmlFor="fn-vertex-chat-model"
                  className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
                >
                  {isEn
                    ? 'Vertex Multimodal & Fast Model'
                    : 'Vertex 多模态与快速模型'}
                </label>
                <input
                  id="fn-vertex-chat-model"
                  data-testid="vertex-chat-model-input"
                  type="text"
                  value={vertexChatModel}
                  onChange={(e) => {
                    googleFormTouchedRef.current = true;
                    invalidateChannelTest();
                    setVertexChatModel(e.target.value);
                  }}
                  className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label
                  htmlFor="fn-vertex-deep-model"
                  className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
                >
                  {isEn
                    ? 'Vertex Deep Reasoning & Embedding'
                    : 'Vertex 深度推理与向量模型'}
                </label>
                <div className="grid grid-cols-2 gap-1.5">
                  <input
                    id="fn-vertex-deep-model"
                    data-testid="vertex-deep-model-input"
                    type="text"
                    value={vertexDeepModel}
                    onChange={(e) => {
                      googleFormTouchedRef.current = true;
                      invalidateChannelTest();
                      setVertexDeepModel(e.target.value);
                    }}
                    aria-label={
                      isEn ? 'Vertex deep reasoning model' : 'Vertex 深度推理模型'
                    }
                    className="h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]"
                  />
                  <input
                    id="fn-vertex-embed-model"
                    data-testid="vertex-embed-model-input"
                    type="text"
                    value={vertexEmbedModel}
                    onChange={(e) => {
                      googleFormTouchedRef.current = true;
                      invalidateChannelTest();
                      setVertexEmbedModel(e.target.value);
                    }}
                    aria-label={
                      isEn ? 'Vertex embedding model' : 'Vertex 向量模型'
                    }
                    className="h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]"
                  />
                </div>
              </div>
              <div className="sm:col-span-2">
                <label
                  htmlFor="fn-vertex-sa"
                  className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
                >
                  {isEn
                    ? 'Optional Service Account JSON (Leave blank to use `gcloud auth application-default login`)'
                    : '可选服务账号 JSON（留空则直接使用 `gcloud auth application-default login`）'}
                </label>
                <textarea
                  id="fn-vertex-sa"
                  data-testid="vertex-credentials-json-input"
                  rows={2}
                  value={vertexCredentialsJson}
                  onChange={(e) => {
                    googleFormTouchedRef.current = true;
                    invalidateChannelTest();
                    setVertexCredentialsJson(e.target.value);
                  }}
                  placeholder='{"type":"service_account", ...}'
                  className="w-full rounded-[6px] border border-[var(--border)] bg-[var(--surface)] p-2 text-[11px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 resize-none focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              data-testid="test-google-provider-btn"
              disabled={busyAction !== null}
              onClick={handleTestGoogle}
              className="min-h-[30px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
            >
              {busyAction === 'test-google' && (
                <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
              )}
              <span>
                {isEn ? 'Test Gemini Connection' : '测试 Gemini 连通性'}
              </span>
            </button>

            <div className="flex flex-wrap items-center gap-1.5">
              {!googleVerifiedForCurrentSnapshot && (
                <button
                  type="button"
                  data-testid="save-google-draft-btn"
                  disabled={busyAction !== null}
                  onClick={() => void handleSaveGoogle(undefined, true)}
                  className="min-h-[30px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--ink-body)] cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
                >
                  {isEn ? 'Save as Unverified Draft' : '保存为未验证草稿'}
                </button>
              )}

              <button
                type="submit"
                data-testid="save-google-provider-btn"
                disabled={busyAction !== null || !googleVerifiedForCurrentSnapshot}
                className="min-h-[30px] px-4 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[var(--ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                {busyAction === 'save-google' || busyAction === 'save-vertex' ? (
                  <Loader2
                    className="w-3.5 h-3.5 animate-spin"
                    aria-hidden="true"
                  />
                ) : (
                  <Check className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>
                  {isEn
                    ? 'Save & Bind All Research Stages'
                    : '保存并绑定全部研究环节'}
                </span>
              </button>
            </div>
          </div>

          {renderUnverifiedDraftNotice(
            'google',
            googleMode === 'gemini_api'
              ? savedGoogleProvider
              : savedVertexProvider,
          )}

          {testResult?.channel === 'google' &&
            testResult.snapshotKey === currentGoogleSnapshotKey && (
              <div
                role="status"
                data-testid="google-test-result"
                className={`rounded-[6px] border px-3 py-2 text-[11.5px] space-y-1 ${
                  testResult.res.ok && !testResult.res.modelMismatch
                    ? 'border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]'
                    : 'border-[var(--danger-border)] bg-[var(--danger-tint)] text-[var(--danger-text)]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span>{testResult.res.message}</span>
                  {testResult.res.latencyMs > 0 && (
                    <span className="tabular-nums shrink-0">
                      {testResult.res.latencyMs}ms
                    </span>
                  )}
                </div>
                {renderThreeStageBadges(testResult.res, 'google')}
              </div>
            )}
        </form>

        {/* Channel 2: Local Official OpenAI Codex CLI */}
        <form
          onSubmit={handleSaveCodex}
          data-testid="channel-panel-codex"
          aria-hidden={activeChannel !== 'codex_cli'}
          className={activeChannel === 'codex_cli' ? 'space-y-3' : 'hidden'}
        >
          <div className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Terminal
                  className="w-4 h-4 text-[var(--accent-text)] shrink-0"
                  aria-hidden="true"
                />
                <span className="text-[12px] font-semibold text-[var(--ink)]">
                  {isEn
                    ? 'Local Official Codex CLI Session (`codex login`)'
                    : '本机官方 Codex CLI 会话（`codex login`）'}
                </span>
                <span
                  className={`px-2 py-0.5 rounded-[5px] text-[10.5px] font-semibold ${
                    codexStatus.loggedIn
                      ? 'border border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]'
                      : 'bg-[var(--subtle)] text-[var(--ink-secondary)]'
                  }`}
                >
                  {codexStatus.loggedIn
                    ? isEn
                      ? `Signed in (${codexStatus.authMode})`
                      : `已登录（${codexStatus.authMode}）`
                    : codexStatus.installed
                      ? isEn
                        ? 'Not signed in'
                        : '未登录'
                      : isEn
                        ? 'CLI not detected'
                        : '未检测到 CLI'}
                </span>
              </div>

              <button
                type="button"
                data-testid="check-codex-status-btn"
                disabled={checkingCodex}
                onClick={() => void handleCheckCodex()}
                className="min-h-[28px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-medium text-[var(--accent-text)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
              >
                <RefreshCw
                  className={`w-3 h-3 ${checkingCodex ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>
                  {isEn ? 'Check Local Codex Login' : '检测本机 Codex 登录'}
                </span>
              </button>
            </div>

            <p className="text-[11.5px] text-[var(--ink-body)]">
              {isEn && /[\u4e00-\u9fff]/.test(codexStatus.statusText)
                ? 'Click "Check Local Codex Login" to inspect `codex login status`.'
                : codexStatus.statusText}
            </p>
            {codexStatus.loginHint && (
              <p className="text-[11px] text-[var(--ink-secondary)]">
                {isEn && /[\u4e00-\u9fff]/.test(codexStatus.loginHint)
                  ? 'Run `codex login` in terminal to sign in with ChatGPT Plus/Pro.'
                  : codexStatus.loginHint}
              </p>
            )}
          </div>

          <div className="space-y-1.5 text-[11.5px]">
            <span className="block font-semibold text-[var(--ink)]">
              {isEn ? 'Eligible Research Stages:' : '适用研究环节：'}
            </span>

            <label
              htmlFor="fn-codex-slot-fast"
              className="flex items-start gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 cursor-pointer"
            >
              <input
                id="fn-codex-slot-fast"
                type="checkbox"
                data-slot="fast_extract"
                checked={codexBindFast}
                onChange={(e) => setCodexBindFast(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                <strong className="font-semibold text-[var(--ink)]">
                  {isEn ? SLOT_META.fast_extract.enTitle : SLOT_META.fast_extract.zhTitle}
                </strong>{' '}
                {isEn
                  ? '— Eligible for text scope filtering, entity extraction & graph curation.'
                  : '— 适用于文本范围筛选、基础实体抽取与图谱整理。'}
              </span>
            </label>

            <label
              htmlFor="fn-codex-slot-deep"
              className="flex items-start gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 cursor-pointer"
            >
              <input
                id="fn-codex-slot-deep"
                type="checkbox"
                data-slot="deep_reasoning"
                checked={codexBindDeep}
                onChange={(e) => setCodexBindDeep(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                <strong className="font-semibold text-[var(--ink)]">
                  {isEn ? SLOT_META.deep_reasoning.enTitle : SLOT_META.deep_reasoning.zhTitle}
                </strong>{' '}
                {isEn
                  ? '— Eligible for Stage 02 3-lens ontology induction, tensions & synthesis.'
                  : '— 适用于阶段 02 三视角本体归纳、张力识别与证据综合。'}
              </span>
            </label>

            <label
              htmlFor="fn-codex-slot-multimodal"
              data-testid="codex-disabled-multimodal_ingest"
              className="flex items-start gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--disabled-bg)] text-[var(--disabled-ink)] px-3 py-2 cursor-not-allowed"
            >
              <input
                id="fn-codex-slot-multimodal"
                type="checkbox"
                disabled
                checked={false}
                aria-disabled="true"
                data-slot="multimodal_ingest"
                readOnly
                className="mt-0.5"
              />
              <span className="text-[var(--ink-secondary)]">
                <strong className="font-semibold text-[var(--ink)]">
                  {isEn
                    ? `${SLOT_META.multimodal_ingest.enTitle} — Unavailable`
                    : `${SLOT_META.multimodal_ingest.zhTitle} — 不可用`}
                </strong>{' '}
                {isEn
                  ? '(Codex CLI is text-only; bind Gemini or an OpenAI-compatible vision/audio model for Stage 01 extraction)'
                  : '（Codex CLI 仅支持文本推理，阶段 01 多模态提取请绑定 Gemini 或 OpenAI 兼容视觉/音频模型）'}
              </span>
            </label>

            <label
              htmlFor="fn-codex-slot-embedding"
              data-testid="codex-disabled-embedding"
              className="flex items-start gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--disabled-bg)] text-[var(--disabled-ink)] px-3 py-2 cursor-not-allowed"
            >
              <input
                id="fn-codex-slot-embedding"
                type="checkbox"
                disabled
                checked={false}
                aria-disabled="true"
                data-slot="embedding"
                readOnly
                className="mt-0.5"
              />
              <span className="text-[var(--ink-secondary)]">
                <strong className="font-semibold text-[var(--ink)]">
                  {isEn
                    ? `${SLOT_META.embedding.enTitle} — Unavailable`
                    : `${SLOT_META.embedding.zhTitle} — 不可用`}
                </strong>{' '}
                {isEn
                  ? '(Codex CLI does not expose a 768d vector embedding endpoint)'
                  : '（Codex CLI 不提供 768d 向量嵌入接口）'}
              </span>
            </label>
          </div>

          <div className="flex flex-wrap items-end justify-between gap-2.5">
            <div className="flex-1 min-w-[180px]">
              <label
                htmlFor="fn-codex-model"
                className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
              >
                {isEn ? 'Codex Model ID' : 'Codex 模型 ID'}
              </label>
              <input
                id="fn-codex-model"
                type="text"
                value={codexModel}
                onChange={(e) => setCodexModel(e.target.value)}
                placeholder="gpt-5-codex"
                className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
              />
            </div>

            <button
              type="submit"
              data-testid="save-codex-provider-btn"
              disabled={busyAction !== null || (!codexBindFast && !codexBindDeep)}
              className="min-h-[32px] px-4 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[var(--ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              {busyAction === 'save-codex' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Check className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>
                {isEn
                  ? 'Bind Codex CLI to Text Research Stages'
                  : '绑定 Codex CLI 到文本研究环节'}
              </span>
            </button>
          </div>
        </form>

        {/* Channel 3: Universal OpenAI-Compatible API */}
        <form
          onSubmit={(e) => void handleSaveOpenAi(e, false)}
          data-testid="channel-panel-openai"
          aria-hidden={activeChannel !== 'openai_compatible'}
          className={
            activeChannel === 'openai_compatible' ? 'space-y-3' : 'hidden'
          }
        >
          {/* F10: Multi-account / multi-profile selector */}
          <div className="space-y-1">
            <label
              htmlFor="fn-oai-profile-selector"
              className="block text-[11px] font-medium text-[var(--ink-secondary)]"
            >
              {isEn ? 'Account / Profile' : '服务配置 / 账号'}
            </label>
            <select
              id="fn-oai-profile-selector"
              data-testid="openai-profile-selector"
              value={selectedOaiProfileId}
              onChange={(e) => handleSelectOaiProfile(e.target.value)}
              className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]"
            >
              {oaiProviders.map((p) => {
                const isActive =
                  p.id === activeBoundOaiProviderId ||
                  computeProviderAffectedSlots(modelStatus, p.id).length > 0;
                const metaParts = [
                  isActive ? (isEn ? 'Active' : '当前生效') : null,
                  p.maskedApiKey || null,
                  p.defaultModel || null,
                ].filter(Boolean);
                return (
                  <option key={p.id} value={p.id}>
                    {p.label}
                    {metaParts.length > 0 ? ` (${metaParts.join(' · ')})` : ''}
                  </option>
                );
              })}
              <option value="__new__">
                {isEn ? '+ New Profile' : '+ 新建配置'}
              </option>
            </select>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <label
                htmlFor="fn-oai-label"
                className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
              >
                {isEn ? 'Provider Label' : '接口名称'}
              </label>
              <input
                id="fn-oai-label"
                type="text"
                value={oaiLabel}
                onChange={(e) => {
                  oaiFormTouchedRef.current = true;
                  setOaiLabel(e.target.value);
                }}
                placeholder={
                  isEn
                    ? 'OpenAI / DeepSeek / Local endpoint'
                    : 'OpenAI / DeepSeek / 本地兼容服务'
                }
                className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
              />
            </div>

            <div>
              <label
                htmlFor="fn-oai-base-url"
                className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
              >
                {isEn ? 'OpenAI-Compatible Base URL' : 'OpenAI 兼容 Base URL'}
              </label>
              <input
                id="fn-oai-base-url"
                data-testid="openai-base-url-input"
                type="url"
                value={oaiBaseUrl}
                onChange={(e) => handleOaiBaseUrlChange(e.target.value)}
                placeholder="https://api.openai.com/v1"
                className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
              />
            </div>

            <div>
              <div className="flex items-center justify-between gap-2 mb-1">
                <label
                  htmlFor="fn-oai-api-key"
                  className="block text-[11px] font-medium text-[var(--ink-secondary)]"
                >
                  API Key{' '}
                  {modelStatus?.envDetected?.openaiApiKey
                    ? isEn
                      ? '(Env detected · Optional)'
                      : '（已检测到环境变量 · 可选）'
                    : isEn
                      ? '(Optional for local endpoints)'
                      : '（本地端点可留空）'}
                </label>
                {oaiSavedKeyOriginMatches && savedOaiProvider?.id && (
                  <div className="inline-flex items-center gap-1.5">
                    <span className="text-[10px] text-[var(--success-text)] font-medium">
                      {isEn ? 'Saved' : '已安全保存'}
                    </span>
                    <button
                      type="button"
                      data-testid="openai-clear-key-btn"
                      disabled={busyAction !== null}
                      onClick={() =>
                        void handleClearProviderCredential(
                          savedOaiProvider.id,
                          'openai',
                        )
                      }
                      className="text-[10px] text-[var(--danger-text)] hover:underline cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed"
                    >
                      {isEn ? 'Clear' : '清空密钥'}
                    </button>
                  </div>
                )}
              </div>
              <input
                ref={openaiKeyInputRef}
                id="fn-oai-api-key"
                data-testid="openai-api-key-input"
                type="password"
                value={oaiApiKey}
                onChange={(e) => {
                  oaiFormTouchedRef.current = true;
                  invalidateChannelTest();
                  setOaiApiKey(e.target.value);
                }}
                placeholder={
                  oaiSavedKeyOriginMatches
                    ? isEn
                      ? 'Saved for this origin (leave blank to keep)'
                      : '已安全保存（留空保持不变）'
                    : 'sk-...'
                }
                className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
              />
            </div>

            <div className="grid grid-cols-2 gap-1.5">
              <div>
                <label
                  htmlFor="fn-oai-model"
                  className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
                >
                  {isEn ? 'Chat Model' : '对话模型'}
                </label>
                <input
                  id="fn-oai-model"
                  data-testid="openai-model-input"
                  type="text"
                  value={oaiModel}
                  onChange={(e) => {
                    oaiFormTouchedRef.current = true;
                    invalidateChannelTest();
                    setOaiModel(e.target.value);
                  }}
                  placeholder="gpt-4o / deepseek-chat"
                  className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                />
              </div>

              <div>
                <label
                  htmlFor="fn-oai-embed-model"
                  className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
                >
                  {isEn ? 'Embedding Model' : '向量模型'}
                </label>
                <input
                  id="fn-oai-embed-model"
                  type="text"
                  value={oaiEmbedModel}
                  onChange={(e) => {
                    oaiFormTouchedRef.current = true;
                    invalidateChannelTest();
                    setOaiEmbedModel(e.target.value);
                  }}
                  placeholder="text-embedding-3-small"
                  className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
            </div>
          </div>

          <div className="space-y-1 text-[11px]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-[var(--ink-secondary)]">
                {isEn ? 'Assign to tasks:' : '勾选要绑定的任务：'}
              </span>
              {ALL_TASK_MODEL_SLOTS.map((slot) => (
                <label
                  key={slot}
                  htmlFor={`fn-oai-bind-${slot}`}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[5px] border cursor-pointer ${
                    oaiSlots[slot]
                      ? 'border-[var(--accent)] bg-[var(--accent-tint)] text-[var(--ink)]'
                      : 'border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)]'
                  }`}
                >
                  <input
                    id={`fn-oai-bind-${slot}`}
                    type="checkbox"
                    checked={oaiSlots[slot]}
                    onChange={(e) =>
                      setOaiSlots((prev) => ({
                        ...prev,
                        [slot]: e.target.checked,
                      }))
                    }
                  />
                  <span>
                    {isEn ? SLOT_META[slot].enTitle : SLOT_META[slot].zhTitle}
                  </span>
                </label>
              ))}
            </div>
            <p className="text-[10.5px] text-[var(--ink-secondary)]">
              {isEn
                ? 'Unchecked tasks keep their existing active routing or automatic fallback.'
                : '未勾选的任务将继续沿用现有已生效服务或自动选路，不会被清空。'}
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              data-testid="test-openai-provider-btn"
              disabled={busyAction !== null}
              onClick={() =>
                void runTest(
                  'openai_compatible',
                  buildTestProviderPayload({
                    kind: 'openai_compatible',
                    baseUrl: oaiBaseUrl.trim() || 'https://api.openai.com/v1',
                    draftApiKey: oaiApiKey,
                    modelId: oaiModel.trim() || 'gpt-4o',
                    exactModelRequired: true,
                    savedProvider:
                      selectedOaiProfileId === '__new__'
                        ? null
                        : selectedOaiProfile,
                  }),
                  'test-oai',
                  currentOaiSnapshotKey,
                )
              }
              className="min-h-[30px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
            >
              {busyAction === 'test-oai' && (
                <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
              )}
              <span>{isEn ? 'Test Connection' : '测试连通性'}</span>
            </button>

            <div className="flex flex-wrap items-center gap-1.5">
              {!oaiVerifiedForCurrentSnapshot && (
                <button
                  type="button"
                  data-testid="save-openai-draft-btn"
                  disabled={busyAction !== null}
                  onClick={() => void handleSaveOpenAi(undefined, true)}
                  className="min-h-[30px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--ink-body)] cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
                >
                  {isEn ? 'Save as Unverified Draft' : '保存为未验证草稿'}
                </button>
              )}

              <button
                type="submit"
                data-testid="save-openai-provider-btn"
                disabled={busyAction !== null || !oaiVerifiedForCurrentSnapshot}
                className="min-h-[30px] px-4 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[var(--ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                {busyAction === 'save-oai' ? (
                  <Loader2
                    className="w-3.5 h-3.5 animate-spin"
                    aria-hidden="true"
                  />
                ) : (
                  <Check className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>{isEn ? 'Save & Bind Provider' : '保存并绑定接口'}</span>
              </button>
            </div>
          </div>

          {renderUnverifiedDraftNotice('openai', selectedOaiProfile)}

          {testResult?.channel === 'openai_compatible' &&
            testResult.snapshotKey === currentOaiSnapshotKey && (
              <div
                role="status"
                data-testid="openai-test-result"
                className={`rounded-[6px] border px-3 py-2 text-[11.5px] space-y-1.5 ${
                  testResult.res.ok && !testResult.res.modelMismatch
                    ? 'border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]'
                    : 'border-[var(--danger-border)] bg-[var(--danger-tint)] text-[var(--danger-text)]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span>
                    {testResult.res.ok && !testResult.res.modelMismatch
                      ? isEn
                        ? `Connected · ${testResult.res.latencyMs}ms — ${testResult.res.message}`
                        : `已连通 · ${testResult.res.latencyMs}ms — ${testResult.res.message}`
                      : testResult.res.message}
                  </span>
                </div>
                {renderThreeStageBadges(testResult.res, 'openai')}
                {testResult.res.detectedModels &&
                  testResult.res.detectedModels.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {testResult.res.detectedModels.slice(0, 6).map((m) => (
                        <button
                          key={m}
                          type="button"
                          onClick={() => {
                            oaiFormTouchedRef.current = true;
                            invalidateChannelTest();
                            setOaiModel(m);
                          }}
                          className="px-2 py-0.5 rounded-[4px] bg-[var(--surface)] border border-[var(--border)] text-[10.5px] tabular-nums text-[var(--ink)] cursor-pointer hover:border-[var(--accent)] hover:text-[var(--accent-text)] transition-colors"
                        >
                          {m}
                        </button>
                      ))}
                    </div>
                  )}
              </div>
            )}
        </form>

        {/* Channel 4: Official Local Antigravity CLI ACP */}
        <form
          onSubmit={handleSaveAgy}
          data-testid="channel-panel-antigravity_acp"
          aria-hidden={activeChannel !== 'antigravity_acp'}
          className={
            activeChannel === 'antigravity_acp' ? 'space-y-3' : 'hidden'
          }
        >
          <div className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Terminal
                  className="w-4 h-4 text-[var(--accent-text)] shrink-0"
                  aria-hidden="true"
                />
                <span className="text-[12px] font-semibold text-[var(--ink)]">
                  {isEn
                    ? 'Local Official Antigravity CLI ACP (`agy acp` + MCP)'
                    : '本机官方 Antigravity CLI ACP（`agy acp` + MCP）'}
                </span>
                <span
                  className={`px-2 py-0.5 rounded-[5px] text-[10.5px] font-semibold ${
                    agyStatus.loggedIn && agyStatus.acpSupported
                      ? 'border border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]'
                      : 'bg-[var(--subtle)] text-[var(--ink-secondary)]'
                  }`}
                >
                  {agyStatus.loggedIn && agyStatus.acpSupported
                    ? isEn
                      ? 'ACP Ready'
                      : 'ACP 已就绪'
                    : agyStatus.acpSupported
                      ? isEn
                        ? 'ACP Installed · Verify Login'
                        : '已安装 ACP · 待验证登录'
                      : agyStatus.installed
                        ? isEn
                          ? 'Upgrade `agy` for ACP'
                          : '请升级 `agy` 以支持 ACP'
                        : isEn
                          ? 'CLI not detected'
                          : '未检测到 CLI'}
                </span>
              </div>

              <button
                type="button"
                data-testid="check-agy-status-btn"
                disabled={checkingAgy}
                onClick={() => void handleCheckAgy()}
                className="min-h-[28px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-medium text-[var(--accent-text)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
              >
                <RefreshCw
                  className={`w-3 h-3 ${checkingAgy ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>{isEn ? 'Check Local ACP' : '检测本机 ACP'}</span>
              </button>
            </div>

            <p className="text-[11.5px] text-[var(--ink-body)]">
              {isEn && /[\u4e00-\u9fff]/.test(agyStatus.statusText)
                ? 'Click "Check Local ACP" to inspect local `agy acp` session status.'
                : agyStatus.statusText}
              {agyStatus.versionText ? ` (${agyStatus.versionText})` : ''}
            </p>
            <p className="text-[11px] text-[var(--ink-secondary)] leading-relaxed">
              {isEn ? (
                <>
                  Invokes FieldNotes skills through native <code>agy acp</code>{' '}
                  and loopback MCP without reading or wrapping raw OAuth tokens.
                </>
              ) : (
                <>
                  通过官方原生 <code>agy acp</code> 协议与本地回环 MCP 桥接调用 FieldNotes 技能，不读取也不封装任何原始 OAuth 凭据。
                </>
              )}
            </p>
            {agyStatus.loginHint && (
              <p className="text-[11px] text-[var(--ink-secondary)]">
                {isEn && /[\u4e00-\u9fff]/.test(agyStatus.loginHint)
                  ? 'Run `agy acp --login` in terminal or sign in to local Antigravity CLI.'
                  : agyStatus.loginHint}
              </p>
            )}
          </div>

          <div className="space-y-1.5 text-[11.5px]">
            <span className="block font-semibold text-[var(--ink)]">
              {isEn ? 'Eligible Research Stages:' : '适用研究环节：'}
            </span>

            <label
              htmlFor="fn-agy-slot-fast"
              className="flex items-start gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 cursor-pointer"
            >
              <input
                id="fn-agy-slot-fast"
                type="checkbox"
                data-slot="fast_extract"
                checked={agyBindFast}
                onChange={(e) => setAgyBindFast(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                <strong className="font-semibold text-[var(--ink)]">
                  {isEn ? SLOT_META.fast_extract.enTitle : SLOT_META.fast_extract.zhTitle}
                </strong>{' '}
                {isEn
                  ? '— Eligible for MCP scope filtering, entity extraction & graph curation.'
                  : '— 适用于经 MCP 执行自主范围筛选、实体抽取与图谱整理。'}
              </span>
            </label>

            <label
              htmlFor="fn-agy-slot-deep"
              className="flex items-start gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 cursor-pointer"
            >
              <input
                id="fn-agy-slot-deep"
                type="checkbox"
                data-slot="deep_reasoning"
                checked={agyBindDeep}
                onChange={(e) => setAgyBindDeep(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                <strong className="font-semibold text-[var(--ink)]">
                  {isEn ? SLOT_META.deep_reasoning.enTitle : SLOT_META.deep_reasoning.zhTitle}
                </strong>{' '}
                {isEn
                  ? '— Primary ACP agent across Stage 01–03 research tasks & MCP skill orchestration.'
                  : '— 作为跨三阶段研究任务与 MCP 技能编排的主力 ACP 智能体。'}
              </span>
            </label>

            <label
              htmlFor="fn-agy-slot-multimodal"
              data-testid="agy-disabled-multimodal_ingest"
              className="flex items-start gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--disabled-bg)] text-[var(--disabled-ink)] px-3 py-2 cursor-not-allowed"
            >
              <input
                id="fn-agy-slot-multimodal"
                type="checkbox"
                disabled
                checked={false}
                aria-disabled="true"
                data-slot="multimodal_ingest"
                readOnly
                className="mt-0.5"
              />
              <span className="text-[var(--ink-secondary)]">
                <strong className="font-semibold text-[var(--ink)]">
                  {isEn
                    ? `${SLOT_META.multimodal_ingest.enTitle} — Unavailable`
                    : `${SLOT_META.multimodal_ingest.zhTitle} — 不可用`}
                </strong>{' '}
                {isEn
                  ? '(Bind Gemini or an OpenAI-compatible vision/audio model for Stage 01 multimodal extraction)'
                  : '（阶段 01 原始多模态提取请绑定 Gemini 或 OpenAI 兼容视觉/音频模型）'}
              </span>
            </label>

            <label
              htmlFor="fn-agy-slot-embedding"
              data-testid="agy-disabled-embedding"
              className="flex items-start gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--disabled-bg)] text-[var(--disabled-ink)] px-3 py-2 cursor-not-allowed"
            >
              <input
                id="fn-agy-slot-embedding"
                type="checkbox"
                disabled
                checked={false}
                aria-disabled="true"
                data-slot="embedding"
                readOnly
                className="mt-0.5"
              />
              <span className="text-[var(--ink-secondary)]">
                <strong className="font-semibold text-[var(--ink)]">
                  {isEn
                    ? `${SLOT_META.embedding.enTitle} — Unavailable`
                    : `${SLOT_META.embedding.zhTitle} — 不可用`}
                </strong>{' '}
                {isEn
                  ? '(ACP CLI does not expose a 768d vector embedding endpoint)'
                  : '（ACP CLI 不提供 768d 向量嵌入接口）'}
              </span>
            </label>
          </div>

          <div className="flex flex-wrap items-end justify-between gap-2.5">
            <div className="flex-1 min-w-[180px]">
              <label
                htmlFor="fn-agy-model"
                className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
              >
                {isEn ? 'Antigravity Model ID' : 'Antigravity 模型标识'}
              </label>
              <input
                id="fn-agy-model"
                type="text"
                value={agyModel}
                onChange={(e) => {
                  invalidateChannelTest();
                  setAgyModel(e.target.value);
                }}
                placeholder="gemini-4-hydrogen"
                className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="test-agy-provider-btn"
                disabled={busyAction !== null}
                onClick={() =>
                  void runTest(
                    'antigravity_acp',
                    {
                      kind: 'antigravity_acp',
                      modelId: agyModel.trim() || 'gemini-4-hydrogen',
                      exactModelRequired: true,
                    },
                    'test-agy',
                    currentAgySnapshotKey,
                  )
                }
                className="min-h-[30px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
              >
                {busyAction === 'test-agy' && (
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                )}
                <span>{isEn ? 'Test ACP Handshake' : '测试 ACP 握手'}</span>
              </button>

              <button
                type="submit"
                data-testid="save-agy-provider-btn"
                disabled={busyAction !== null || (!agyBindFast && !agyBindDeep)}
                className="min-h-[30px] px-4 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[var(--ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                {busyAction === 'save-agy' ? (
                  <Loader2
                    className="w-3.5 h-3.5 animate-spin"
                    aria-hidden="true"
                  />
                ) : (
                  <Check className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>
                  {isEn ? 'Bind Antigravity ACP' : '绑定 Antigravity ACP'}
                </span>
              </button>
            </div>
          </div>

          {testResult?.channel === 'antigravity_acp' &&
            testResult.snapshotKey === currentAgySnapshotKey && (
              <div
                role="status"
                data-testid="agy-test-result"
                className={`rounded-[6px] border px-3 py-2 text-[11.5px] flex items-center justify-between gap-2 ${
                  testResult.res.ok && !testResult.res.modelMismatch
                    ? 'border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]'
                    : 'border-[var(--danger-border)] bg-[var(--danger-tint)] text-[var(--danger-text)]'
                }`}
              >
                <span>{testResult.res.message}</span>
                {testResult.res.latencyMs > 0 && (
                  <span className="tabular-nums shrink-0">
                    {testResult.res.latencyMs}ms
                  </span>
                )}
              </div>
            )}
        </form>
      </div>

      {/* Section 3: External Apps MCP Integration (B13) */}
      {(onOpenPlugins || onOpenPluginConnect) && (
        <section
          data-testid="external-apps-mcp-section"
          className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] px-3 py-2.5 flex flex-wrap items-center justify-between gap-2"
        >
          <div className="min-w-0 space-y-0.5">
            <p className="text-[11.5px] font-semibold text-[var(--ink)]">
              {isEn ? 'External Apps (MCP)' : '外部应用集成（MCP）'}
            </p>
            <p className="text-[10.5px] text-[var(--ink-secondary)]">
              {isEn
                ? 'Connect Codex, Claude Code, Antigravity, Cindy, Cursor, or DeepSeek via MCP.'
                : '将研究工作区与 Codex、Claude Code、Antigravity、Cindy、Cursor 或 DeepSeek 通过 MCP 联动。'}
            </p>
          </div>
          <button
            type="button"
            data-testid="external-apps-mcp-open-btn"
            onClick={() => (onOpenPlugins ?? onOpenPluginConnect)?.()}
            className="h-7 px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--accent-text)] inline-flex items-center gap-1 cursor-pointer shrink-0 transition-colors"
          >
            <Plug className="w-3 h-3" aria-hidden="true" />
            <span>{isEn ? 'Configure MCP' : '配置外部应用'}</span>
          </button>
        </section>
      )}

      {/* Feedback Banner */}
      {feedbackError && (
        <p
          role="alert"
          data-testid="setup-feedback-error"
          className="rounded-[8px] border border-[var(--danger-border)] bg-[var(--danger-tint)] px-3 py-2 text-[11.5px] text-[var(--danger-text)]"
        >
          {feedbackError}
        </p>
      )}
      {feedbackSuccess && (
        <div
          role="status"
          data-testid="setup-feedback-success"
          className="rounded-[8px] border border-[var(--success-border)] bg-[var(--success-tint)] px-3 py-2 text-[11.5px] text-[var(--success-text)] flex items-center gap-1.5"
        >
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{feedbackSuccess}</span>
        </div>
      )}
    </div>
  );
}

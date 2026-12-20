import React from 'react';
import { AlertCircle, AlertTriangle, Check, CheckCircle2, Loader2, RefreshCw } from 'lucide-react';
import type {
  ModelOnboardingStatus, ProviderAuthMode, ProviderKind, ProviderProfileDTO,
  SlotBindingMode, TaskModelSlot, TestProviderRequest, TestProviderResponse, UpsertProviderRequest,
} from '../domain/apiTypes';

export const DEFAULT_LOCAL_DEPLOY_BASE_URL = 'http://127.0.0.1:8000/v1';
export const DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC = 60;
export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_NPX_MCP_CMD = 'npx -y -p github:archiejc/Fieldnotes-Agents fieldnotes-mcp';

// Shared cobalt + neutral chrome tokens (opaque surfaces, UI sans, zero purple)
export const CLS_DISABLED =
  'disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed';
const CB = 'rounded-[6px] inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors';
const CBO = `border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] ${CB}`;
export const CLS_BTN_PRIMARY =
  `h-8 px-3.5 bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] text-[11.5px] font-semibold disabled:border ${CLS_DISABLED} ${CB}`;
export const CLS_BTN_SECONDARY = `h-8 px-3 text-[11.5px] font-medium text-[var(--ink)] ${CLS_DISABLED} ${CBO}`;
export const CLS_BTN_DRAFT = `h-8 px-2.5 text-[11px] font-medium text-[var(--ink-body)] ${CLS_DISABLED} ${CBO}`;
export const CLS_BTN_ACCENT_OUTLINE = `min-h-[28px] px-3 text-[11.5px] font-medium text-[var(--accent-text)] ${CLS_DISABLED} ${CBO}`;
export const CLS_BTN_DANGER = `px-2.5 py-1 rounded-[6px] bg-[var(--danger)] text-[var(--accent-ink)] text-[10.5px] font-semibold cursor-pointer disabled:border ${CLS_DISABLED}`;
export const CLS_BADGE_OK = 'border border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]';
export const CLS_BADGE_ERR = 'border border-[var(--danger-border)] bg-[var(--danger-tint)] text-[var(--danger-text)]';
export const CLS_BADGE_NEUTRAL = 'border border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)]';
export const CLS_BADGE_ACCENT = 'border border-[var(--accent-border)] bg-[var(--accent-tint)] text-[var(--accent-text)]';
export const CLS_PANEL = 'rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-3.5 space-y-2.5 min-w-0';
export const CLS_RAIL_PANEL = 'rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3 space-y-2 min-w-0';
export const CLS_PLACEHOLDER = 'placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100';
const CFC = `rounded-[6px] border border-[var(--border)] bg-[var(--surface)] text-[var(--ink)] focus:outline-none focus:border-[var(--accent)] ${CLS_PLACEHOLDER}`;
export const CLS_INPUT_SM = `w-full h-8 px-2.5 text-[11.5px] min-w-0 ${CFC}`;
export const CLS_INPUT_XS = `h-7 px-2 text-[11px] min-w-0 ${CLS_DISABLED} ${CFC}`;
export const CLS_INPUT_MD = `w-full h-9 px-3 text-[12px] min-w-0 ${CFC}`;
export const CLS_TEXTAREA_SM = `w-full p-2 text-[11px] resize-none ${CFC}`;
export const CLS_LABEL_SM = 'block text-[11px] font-medium text-[var(--ink-secondary)] mb-1';
export const CLS_LABEL_MD = 'block text-[12px] font-medium text-[var(--ink-body)] mb-1';
export const CLS_LABEL_STRONG_SM = 'text-[11px] font-medium text-[var(--ink)]';
export const CLS_TAB_TRACK = 'inline-flex flex-wrap items-center gap-1 p-1 rounded-[8px] bg-[var(--subtle)] border border-[var(--border)]';
export const CLS_TAB_ACTIVE = 'bg-[var(--surface)] text-[var(--ink)] font-semibold shadow-xs';
export const CLS_TAB_IDLE = 'text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium';
export const CLS_CHIP_ACTIVE = 'border-[var(--accent)] bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold';
export const CLS_CHIP_IDLE = 'border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)] hover:text-[var(--ink)]';
export const CLS_CLEAR_KEY_BTN = `text-[10px] text-[var(--danger-text)] hover:underline cursor-pointer whitespace-nowrap ${CLS_DISABLED}`;
export const CLS_FX_BETWEEN = 'flex flex-wrap items-center justify-between gap-2';
export const CLS_MUTED_XS = 'text-[10.5px] text-[var(--ink-secondary)]';
export const CLS_CARD_OPT = 'rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--accent)] px-3 py-2 text-left space-y-0.5 cursor-pointer';
export const CLS_SM_SURFACE = 'rounded-[6px] border border-[var(--border)] bg-[var(--surface)]';
export const CLS_SM_RAIL = 'rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)]';
export const CLS_RAIL_BOX = 'rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)]';
export const CLS_SURFACE_BOX = 'rounded-[8px] border border-[var(--border)] bg-[var(--surface)]';

export interface GuardedTestOpts {
  reqIdRef: React.MutableRefObject<number>
  snapRef: React.MutableRefObject<string>
  snapshotKey: string
  epochCheck?: () => boolean
  isBusy: () => boolean
  setBusy: (on: boolean) => void
  onStart?: () => void
  onResult: (entry: { res: TestProviderResponse, snapshotKey: string }) => void
  exec: () => Promise<TestProviderResponse>
  makeError: (err: unknown) => TestProviderResponse
}

export async function runGuardedProviderTest(o: GuardedTestOpts): Promise<void> {
  if (o.isBusy()) return;
  const reqId = ++o.reqIdRef.current;
  o.snapRef.current = o.snapshotKey;
  o.setBusy(true);
  o.onStart?.();
  const ok = () =>
    (o.epochCheck ? o.epochCheck() : true) &&
    shouldApplyAsyncTestResponse({
      requestId: reqId,
      latestRequestId: o.reqIdRef.current,
      requestSnapshotKey: o.snapshotKey,
      currentSnapshotKey: o.snapRef.current,
    });
  try {
    const res = await o.exec();
    if (ok()) o.onResult({ res, snapshotKey: o.snapshotKey });
  } catch (err) {
    if (ok()) o.onResult({ res: o.makeError(err), snapshotKey: o.snapshotKey });
  } finally {
    if ((o.epochCheck ? o.epochCheck() : true) && reqId === o.reqIdRef.current) o.setBusy(false);
  }
}

const VIRTUAL_PROVIDER_ID_RE = /^(?:local:deterministic|env:|cli:|builtin:)/;
const ORDERED_SLOTS: TaskModelSlot[] = ['deep_reasoning', 'fast_extract', 'multimodal_ingest', 'embedding'];

export const isVirtualProviderId = (id: string | null | undefined): boolean => Boolean(id && VIRTUAL_PROVIDER_ID_RE.test(id));
export const errMessage = (err: unknown, fallback: string): string => (err instanceof Error ? err.message : fallback);

export function normalizeProviderOrigin(rawUrl: string | null | undefined): string | null {
  if (!rawUrl?.trim()) return null;
  try {
    return new URL(rawUrl.trim()).origin.toLowerCase();
  } catch {
    return null;
  }
}

const normalizeBaseUrl = (raw: string | null | undefined) => (raw ?? '').trim().replace(/\/+$/, '');
const isUrlBased = (kind: ProviderKind, baseUrl?: string | null) =>
  kind === 'openai_compatible' || kind === 'pi_cli' || (kind === 'gemini_api' && Boolean(baseUrl?.trim()));

export function resolveActiveBoundProviderId(
  modelStatus: ModelOnboardingStatus | null | undefined,
  kind?: ProviderKind | null,
): string | null {
  if (!modelStatus?.slots) return null;
  for (const slot of ORDERED_SLOTS) {
    const b = modelStatus.slots[slot];
    if (!b?.configured || !b.providerId || isVirtualProviderId(b.providerId)) continue;
    if (!kind || b.providerKind === kind || modelStatus.providers?.some((p) => p.id === b.providerId && p.kind === kind)) {
      return b.providerId;
    }
  }
  return null;
}

export function findMatchingSavedProvider(
  providers: ReadonlyArray<ProviderProfileDTO> | null | undefined,
  kind: ProviderKind,
  baseUrl?: string | null,
  preferredId?: string | null,
): ProviderProfileDTO | null {
  if (!providers?.length) return null;
  const origin = normalizeProviderOrigin(baseUrl);
  const matches = kind === 'openai_compatible'
    ? (origin ? providers.filter((p) => p.kind === kind && normalizeProviderOrigin(p.baseUrl) === origin) : [])
    : providers.filter((p) => p.kind === kind);
  return matches.length ? ((preferredId && matches.find((p) => p.id === preferredId)) || matches[0] || null) : null;
}

export const pickInitialProfileId = (list: ReadonlyArray<ProviderProfileDTO>, preferredId: string | null): string =>
  preferredId && list.some((p) => p.id === preferredId) ? preferredId : (list[0]?.id ?? '__new__');

export function formatActiveEngineLabel(modelStatus: ModelOnboardingStatus | null | undefined, isEn: boolean): string {
  const ace = modelStatus?.activeConversationEngine;
  if (ace?.configured) return `${ace.serviceLabel}${ace.modelId ? ` · ${ace.modelId}` : ''}`;
  const slot = modelStatus?.slots?.deep_reasoning?.configured
    ? modelStatus.slots.deep_reasoning
    : modelStatus?.slots?.fast_extract?.configured ? modelStatus.slots.fast_extract : null;
  if (slot) {
    const prof = modelStatus?.providers?.find((p) => p.id === slot.providerId);
    return `${slot.providerLabel ?? prof?.label ?? slot.providerId ?? ''}${slot.modelId ? ` · ${slot.modelId}` : ''}`;
  }
  return isEn ? 'existing active engine' : '当前已生效引擎';
}

export interface AsyncTestResponseGuardInput {
  requestId: number
  latestRequestId: number
  requestSnapshotKey: string
  currentSnapshotKey: string
}

export const shouldApplyAsyncTestResponse = (i: AsyncTestResponseGuardInput): boolean =>
  i.requestId === i.latestRequestId && i.requestSnapshotKey === i.currentSnapshotKey;

export const providerStatusVersionOf = (p: Pick<ProviderProfileDTO, 'configVersion' | 'credentialVersion'>): number =>
  (p.configVersion ?? 0) + (p.credentialVersion ?? 0);

export function isStaleRefreshedStatusResponse(
  nextStatus: ModelOnboardingStatus | null | undefined,
  latestStatus: ModelOnboardingStatus | null | undefined,
): boolean {
  const latest = latestStatus?.providers ?? [];
  if (!nextStatus || !latest.length) return false;
  const nextById = new Map((nextStatus.providers ?? []).map((p) => [p.id, p]));
  return latest.some((lp) => {
    const np = nextById.get(lp.id);
    return Boolean(np && np.instanceToken === lp.instanceToken && providerStatusVersionOf(np) < providerStatusVersionOf(lp));
  });
}

export interface ModelTestSnapshotParams {
  profileId?: string | null, kind: ProviderKind | string, googleMode?: 'gemini_api' | 'vertex_adc' | null
  baseUrl?: string | null, modelId?: string | null, deepModel?: string | null, embedModel?: string | null
  authMode?: ProviderAuthMode | string | null, apiKeyDraft?: string | null, hasSavedApiKey?: boolean
  savedCredentialVersion?: number | null, headers?: Record<string, string> | null
  timeoutSec?: string | number | null, vertexProject?: string | null, vertexLocation?: string | null
  vertexCredentialsJson?: string | null, hasSavedCredentialsJson?: boolean, envKeyDetected?: boolean
}

export function buildModelTestSnapshotKey(p: ModelTestSnapshotParams): string {
  const headers = p.headers ? Object.keys(p.headers).sort().map((k) => [k, p.headers?.[k] ?? '']) : [];
  return JSON.stringify({
    profileId: p.profileId ?? null, kind: p.kind, googleMode: p.googleMode ?? null,
    baseUrl: (p.baseUrl ?? '').trim(), modelId: (p.modelId ?? '').trim(),
    deepModel: (p.deepModel ?? '').trim(), embedModel: (p.embedModel ?? '').trim(),
    authMode: p.authMode ?? null, apiKeyDraft: p.apiKeyDraft ?? '',
    hasSavedApiKey: Boolean(p.hasSavedApiKey), savedCredentialVersion: p.savedCredentialVersion ?? 0,
    headers, timeoutSec: p.timeoutSec != null ? String(p.timeoutSec).trim() : '',
    vertexProject: (p.vertexProject ?? '').trim(), vertexLocation: (p.vertexLocation ?? '').trim(),
    vertexCredentialsJson: (p.vertexCredentialsJson ?? '').trim(),
    hasSavedCredentialsJson: Boolean(p.hasSavedCredentialsJson), envKeyDetected: Boolean(p.envKeyDetected),
  });
}

export function doesSavedOriginMatch(
  saved: Pick<ProviderProfileDTO, 'hasApiKey' | 'baseUrl' | 'credentialOrigin'> | null | undefined,
  targetBaseUrl?: string | null,
): boolean {
  if (!saved?.hasApiKey) return false;
  const sOrig = saved.credentialOrigin?.trim().toLowerCase() || normalizeProviderOrigin(saved.baseUrl);
  const tOrig = normalizeProviderOrigin(targetBaseUrl);
  return Boolean(sOrig && tOrig && sOrig === tOrig);
}

export function resolveAuthModeForRequest(p: {
  kind: ProviderKind, draftApiKey: string, baseUrl?: string | null
  savedProvider?: Pick<ProviderProfileDTO, 'hasApiKey' | 'baseUrl' | 'credentialOrigin'> | null, envKeyDetected?: boolean
}): ProviderAuthMode {
  if (p.draftApiKey.trim().length > 0) return 'replace';
  if (p.kind === 'gemini_api' && p.envKeyDetected && !p.baseUrl?.trim()) return 'saved';
  if (p.savedProvider?.hasApiKey) {
    return !isUrlBased(p.kind, p.baseUrl) || doesSavedOriginMatch(p.savedProvider, p.baseUrl) ? 'saved' : 'anonymous';
  }
  return 'anonymous';
}

export function buildTestProviderPayload(p: {
  kind: ProviderKind, providerId?: string, baseUrl?: string | null, draftApiKey?: string
  modelId?: string | null, slot?: TaskModelSlot, timeoutSec?: number, exactModelRequired?: boolean
  extraConfig?: TestProviderRequest['extraConfig'], savedProvider?: ProviderProfileDTO | null, envKeyDetected?: boolean
}): TestProviderRequest {
  const draft = (p.draftApiKey ?? '').trim();
  const authMode = resolveAuthModeForRequest({
    kind: p.kind, draftApiKey: draft, baseUrl: p.baseUrl, savedProvider: p.savedProvider, envKeyDetected: p.envKeyDetected,
  });
  const id = p.providerId ?? p.savedProvider?.id;
  return {
    kind: p.kind, authMode,
    ...(p.baseUrl !== undefined ? { baseUrl: p.baseUrl } : {}),
    ...(p.modelId !== undefined ? { modelId: p.modelId } : {}),
    ...(p.slot !== undefined ? { slot: p.slot } : {}),
    ...(p.timeoutSec !== undefined ? { timeoutSec: p.timeoutSec } : {}),
    ...(p.exactModelRequired !== undefined ? { exactModelRequired: p.exactModelRequired } : {}),
    ...(p.extraConfig !== undefined ? { extraConfig: p.extraConfig } : {}),
    ...(authMode === 'replace' ? { apiKey: draft, ...(id ? { providerId: id } : {}) } : {}),
    ...(authMode === 'saved' && id ? { providerId: id } : {}),
    ...(authMode === 'anonymous' ? { apiKey: '' } : {}),
  };
}

export function buildSaveProviderPayload(p: {
  id?: string, kind: ProviderKind, label: string, baseUrl?: string | null, draftApiKey?: string
  defaultModel?: string | null, timeoutSec?: number, extraConfig?: UpsertProviderRequest['extraConfig']
  enabled?: boolean, saveAsDraft?: boolean, createNew?: boolean
  bindSlots?: Partial<Record<TaskModelSlot, string>>, slotModes?: Partial<Record<TaskModelSlot, SlotBindingMode>>
  savedProvider?: ProviderProfileDTO | null, envKeyDetected?: boolean
}): UpsertProviderRequest {
  const draft = (p.draftApiKey ?? '').trim();
  const authMode = resolveAuthModeForRequest({
    kind: p.kind, draftApiKey: draft, baseUrl: p.baseUrl, savedProvider: p.savedProvider, envKeyDetected: p.envKeyDetected,
  });
  const id = p.createNew ? undefined : (p.id ?? p.savedProvider?.id);
  return {
    ...(id ? { id } : {}), kind: p.kind, label: p.label,
    ...(p.baseUrl !== undefined ? { baseUrl: p.baseUrl } : {}), authMode,
    ...(p.defaultModel !== undefined ? { defaultModel: p.defaultModel } : {}),
    ...(p.timeoutSec !== undefined ? { timeoutSec: p.timeoutSec } : {}),
    ...(p.extraConfig !== undefined ? { extraConfig: p.extraConfig } : {}),
    enabled: p.saveAsDraft ? false : (p.enabled ?? true),
    ...(p.saveAsDraft ? { saveAsDraft: true } : {}),
    ...(p.createNew ? { createNew: true } : {}),
    ...(!p.saveAsDraft && p.bindSlots ? { bindSlots: p.bindSlots } : {}),
    ...(!p.saveAsDraft && p.slotModes ? { slotModes: p.slotModes } : {}),
    ...(authMode === 'replace' ? { apiKey: draft } : authMode === 'anonymous' && p.savedProvider?.hasApiKey ? { apiKey: null } : {}),
  };
}

export interface VertexCredentialsValidationResult { valid: boolean, errorZh?: string, errorEn?: string }

const VERTEX_RULES: Record<string, { fields: string[], zh: string, en: string }> = {
  service_account: {
    fields: ['client_email', 'private_key'],
    zh: 'service_account JSON 缺少有效的 client_email 或 private_key 字段。',
    en: 'service_account JSON must include non-empty client_email and private_key.',
  },
  authorized_user: {
    fields: ['client_id', 'refresh_token'],
    zh: 'authorized_user JSON 缺少有效的 client_id 或 refresh_token 字段。',
    en: 'authorized_user JSON must include non-empty client_id and refresh_token.',
  },
  external_account: {
    fields: ['audience'],
    zh: 'external_account JSON 缺少有效的 audience 字段。',
    en: 'external_account JSON must include a non-empty audience.',
  },
};

export function validateVertexCredentialsJson(rawJson: string): VertexCredentialsValidationResult {
  const trimmed = rawJson.trim();
  if (!trimmed) return { valid: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { valid: false, errorZh: '服务账号 JSON 语法无效，请检查大括号与引号格式。', errorEn: 'Invalid JSON syntax in Vertex service account credentials.' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, errorZh: '服务账号凭据必须是 JSON 对象。', errorEn: 'Vertex credentials must be a JSON object.' };
  }
  const rec = parsed as Record<string, unknown>;
  const rule = VERTEX_RULES[typeof rec.type === 'string' ? rec.type.trim() : ''];
  if (!rule) {
    return {
      valid: false,
      errorZh: 'Vertex 凭据 JSON 的 type 字段无效（需为 service_account、authorized_user 或 external_account）。',
      errorEn: 'Vertex credentials JSON must specify type "service_account", "authorized_user", or "external_account".',
    };
  }
  const ok = rule.fields.every((f) => typeof rec[f] === 'string' && (rec[f] as string).trim().length > 0);
  return ok ? { valid: true } : { valid: false, errorZh: rule.zh, errorEn: rule.en };
}

export interface ProviderVerificationGateParams {
  kind: ProviderKind, currentSnapshotKey: string
  testResult: { res: TestProviderResponse, snapshotKey: string } | null
  savedProfile: ProviderProfileDTO | null, createNew?: boolean, baseUrl?: string | null
  modelId?: string | null, deepModel?: string | null, embedModel?: string | null
  draftApiKey?: string | null, vertexProject?: string | null, vertexLocation?: string | null
  vertexCredentialsJson?: string | null, timeoutSec?: string | number | null
  envDetected?: ModelOnboardingStatus['envDetected'] | null, modelStatusSlots?: ModelOnboardingStatus['slots'] | null
}

export function evaluateProviderVerificationGate(p: ProviderVerificationGateParams): boolean {
  if (p.kind === 'vertex_adc') {
    const raw = (p.vertexCredentialsJson ?? '').trim();
    if (!validateVertexCredentialsJson(raw).valid) return false;
    if (!p.envDetected?.vertexAdc && !raw && !p.savedProfile?.extraConfig?.hasCredentialsJson) return false;
  }
  if (p.testResult?.snapshotKey === p.currentSnapshotKey && p.testResult.res.ok && p.testResult.res.modelMismatch !== true) return true;
  const prof = p.savedProfile;
  if (p.createNew || !prof || prof.enabled !== true || prof.lastTestOk !== true || p.draftApiKey?.trim() || p.vertexCredentialsJson?.trim()) return false;
  if (p.kind === 'pi_cli' || p.kind === 'openai_compatible' || (p.kind === 'gemini_api' && (p.baseUrl?.trim() || prof.baseUrl?.trim()))) {
    if (normalizeBaseUrl(p.baseUrl) !== normalizeBaseUrl(prof.baseUrl)) return false;
    if (prof.verifiedOrigin) {
      const curOrigin = normalizeProviderOrigin(p.baseUrl);
      if (!curOrigin || curOrigin !== prof.verifiedOrigin.trim().toLowerCase()) return false;
    }
    if (prof.hasApiKey && !doesSavedOriginMatch(prof, p.baseUrl)) return false;
  }
  if (p.kind === 'gemini_api' && !prof.hasApiKey && !p.envDetected?.geminiApiKey) return false;
  if ((p.modelId ?? '').trim() !== (prof.verifiedModel ?? prof.defaultModel ?? '').trim()) return false;
  if (p.deepModel != null) {
    const s = p.modelStatusSlots?.deep_reasoning;
    if (p.deepModel.trim() !== (s?.providerId === prof.id && s.modelId ? s.modelId.trim() : 'gemini-4-hydrogen')) return false;
  }
  if (p.embedModel != null) {
    const s = p.modelStatusSlots?.embedding;
    if (p.kind === 'openai_compatible' && s?.providerId !== prof.id && !prof.verifiedCapabilities?.includes('embedding')) return false;
    const def = p.kind === 'openai_compatible' ? 'text-embedding-3-small' : 'gemini-embedding-2';
    if (p.embedModel.trim() !== (s?.providerId === prof.id && s.modelId ? s.modelId.trim() : def)) return false;
  }
  if (p.kind === 'pi_cli' && p.timeoutSec != null) {
    const savedT = prof.timeoutSec ?? prof.extraConfig?.timeoutSec ?? DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC;
    const curT = Number(String(p.timeoutSec).trim());
    if (!Number.isFinite(curT) || Math.round(curT) !== Math.round(savedT)) return false;
  }
  if (p.kind === 'vertex_adc') {
    if ((p.vertexProject ?? '').trim() !== (prof.extraConfig?.project ?? '').trim()) return false;
    if (((p.vertexLocation ?? '').trim() || 'us-central1') !== (prof.extraConfig?.location ?? 'us-central1').trim()) return false;
  }
  return true;
}

export interface ThreeStageDiagnostics {
  reachable: boolean | null, inCatalog: boolean | null, verified: boolean | null, hasAnyStageInfo: boolean
}

export function formatThreeStageTestDiagnostics(res: TestProviderResponse): ThreeStageDiagnostics {
  const reachable = typeof res.serviceReachable === 'boolean' ? res.serviceReachable : (res.ok ? true : null);
  const inCatalog = res.modelInCatalog !== undefined ? res.modelInCatalog : null;
  const verified = res.capability === 'embedding'
    ? (typeof res.embeddingVerified === 'boolean' ? res.embeddingVerified : res.ok)
    : (typeof res.inferenceVerified === 'boolean' ? res.inferenceVerified : res.ok);
  return {
    reachable, inCatalog, verified,
    hasAnyStageInfo: typeof res.serviceReachable === 'boolean' || res.modelInCatalog !== undefined ||
      typeof res.inferenceVerified === 'boolean' || typeof res.embeddingVerified === 'boolean',
  };
}

export function ModelMismatchHint({
  requestedModel, effectiveModel, downgradeReason, isEn, className = 'text-[10.5px] text-[var(--tension-text)]',
}: { requestedModel?: string | null, effectiveModel?: string | null, downgradeReason?: string | null, isEn: boolean, className?: string }) {
  if (!requestedModel || !effectiveModel || requestedModel === effectiveModel) return null;
  const txt = isEn ? `Requested ${requestedModel} -> Effective ${effectiveModel}` : `请求模型 ${requestedModel} -> 实际生效 ${effectiveModel}`;
  return <span className={className}>{txt}{downgradeReason ? ` (${downgradeReason})` : ''}</span>;
}

export function ThreeStageBadges({ res, testIdPrefix, isEn }: { res: TestProviderResponse, testIdPrefix: string, isEn: boolean }) {
  const stages = formatThreeStageTestDiagnostics(res);
  if (!stages.hasAnyStageInfo) return null;
  const items = [
    { key: 'reachable', label: isEn ? 'Reachable' : '服务可达', state: stages.reachable },
    { key: 'catalog', label: isEn ? 'In Catalog' : '模型存在', state: stages.inCatalog },
    { key: 'verified', label: isEn ? 'Verified' : '推理/向量验证通过', state: stages.verified },
  ];
  return (
    <div data-testid={`${testIdPrefix}-three-stage`} className="flex flex-wrap items-center gap-1.5 pt-1 text-[10.5px]">
      {items.map((it) => {
        const cls = it.state === true ? `${CLS_BADGE_OK} font-medium` : it.state === false ? `${CLS_BADGE_ERR} font-medium` : CLS_BADGE_NEUTRAL;
        return <span key={it.key} className={`px-2 py-0.5 rounded-[4px] ${cls}`}>{it.label}: {it.state === true ? '✓' : it.state === false ? '✕' : '–'}</span>;
      })}
      <ModelMismatchHint requestedModel={res.requestedModel} effectiveModel={res.effectiveModel} downgradeReason={res.downgradeReason} isEn={isEn} />
    </div>
  );
}

export function TestResultBanner({ res, testId, prefix, isEn, title, detail, errorKind }: {
  res: TestProviderResponse, testId: string, prefix: string, isEn: boolean, title?: string, detail?: string, errorKind?: string
}) {
  const ok = Boolean(res.ok && !res.modelMismatch);
  return (
    <div role="status" data-testid={testId} data-error-kind={errorKind} className={`rounded-[6px] px-2.5 py-2 text-[11px] space-y-1 ${ok ? CLS_BADGE_OK : CLS_BADGE_ERR}`}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-semibold min-w-0">
          {ok ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" /> : <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />}
          <span className="break-words">{title ?? res.message}</span>
        </div>
        {res.latencyMs > 0 && !title && <span className="tabular-nums shrink-0">{res.latencyMs}ms</span>}
      </div>
      {detail && <p className="text-[10.5px] text-[var(--ink-body)] break-words">{detail}</p>}
      <ThreeStageBadges res={res} testIdPrefix={prefix} isEn={isEn} />
    </div>
  );
}

export function SetupFeedbackBanner({ tone, testId, text, className = 'rounded-[8px] px-3 py-2 text-[11.5px]' }: {
  tone: 'success' | 'error' | 'info' | 'warning', testId?: string, text: string, className?: string
}) {
  const isOk = tone === 'success';
  const cls = isOk ? CLS_BADGE_OK : tone === 'error' || tone === 'warning' ? CLS_BADGE_ERR : CLS_BADGE_NEUTRAL;
  return (
    <div role={tone === 'error' ? 'alert' : 'status'} data-testid={testId} className={`${className} flex items-center gap-1.5 ${cls}`}>
      {isOk ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" /> : <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />}
      <span className="break-words">{text}</span>
    </div>
  );
}

export function UnverifiedDraftNotice({ testId = 'unverified-draft-notice', profile, showForce, activeEngineLabel, isEn }: {
  testId?: string, profile: ProviderProfileDTO | null | undefined, showForce: boolean, activeEngineLabel: string, isEn: boolean
}) {
  const draft = profile?.unverifiedDraft ?? null;
  if (!profile?.hasUnverifiedDraft && !draft && !showForce) return null;
  const summary = [draft?.baseUrl, draft?.defaultModel].filter(Boolean).join(' · ');
  return (
    <div role="status" data-testid={testId} className="rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] px-2.5 py-2 text-[11px] text-[var(--ink-body)] space-y-1">
      <p className="font-medium text-[var(--ink)]">
        {isEn ? `Unverified draft saved separately${summary ? ` (${summary})` : ''}.` : `未验证草稿已单独保存${summary ? `（${summary}）` : ''}。`}
      </p>
      <p className={CLS_MUTED_XS}>
        {isEn ? `Your currently active working engine (${activeEngineLabel}) stays enabled and undisturbed.` : `当前正在使用的引擎（${activeEngineLabel}）保持启用且未受影响。`}
      </p>
      {draft?.lastTestError && <p className={CLS_MUTED_XS}>{draft.lastTestError}</p>}
    </div>
  );
}

export function SlotCheckboxRow({ id, slot, title, description, checked, disabled, testId, onChange }: {
  id: string, slot: TaskModelSlot, title: string, description: string, checked: boolean, disabled?: boolean, testId?: string, onChange?: (v: boolean) => void
}) {
  const rowCls = disabled ? 'bg-[var(--disabled-bg)] text-[var(--disabled-ink)] cursor-not-allowed' : 'bg-[var(--surface)] cursor-pointer';
  return (
    <label htmlFor={id} data-testid={testId} className={`flex items-start gap-2 rounded-[6px] border border-[var(--border)] px-3 py-2 ${rowCls}`}>
      <input
        id={id} type="checkbox" data-slot={slot} checked={disabled ? false : checked} disabled={disabled}
        aria-disabled={disabled || undefined} readOnly={disabled}
        onChange={disabled ? undefined : (e) => onChange?.(e.target.checked)} className="mt-0.5"
      />
      <span className={disabled ? 'text-[var(--ink-secondary)]' : undefined}>
        <strong className="font-semibold text-[var(--ink)]">{title}</strong> {description}
      </span>
    </label>
  );
}

export function SaveActionButton({ type = 'submit', testId, disabled, loading, label, onClick, variant = 'primary' }: {
  type?: 'button' | 'submit', testId: string, disabled: boolean, loading: boolean, label: string, onClick?: () => void, variant?: 'primary' | 'secondary'
}) {
  return (
    <button type={type} data-testid={testId} disabled={disabled} onClick={onClick} className={variant === 'primary' ? CLS_BTN_PRIMARY : CLS_BTN_SECONDARY}>
      {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Check className="w-3.5 h-3.5" aria-hidden="true" />}
      <span>{label}</span>
    </button>
  );
}

export function SetupActionRow({
  testBtnId, testDisabled, testLoading, testLabel, showTestIcon = false, onTest,
  showDraft, draftBtnId, draftDisabled, draftLabel, onDraft,
  saveBtnId, saveDisabled, saveLoading, saveLabel, saveVariant = 'secondary',
}: {
  testBtnId: string, testDisabled: boolean, testLoading: boolean, testLabel: string, showTestIcon?: boolean, onTest: () => void
  showDraft: boolean, draftBtnId: string, draftDisabled: boolean, draftLabel: string, onDraft: () => void
  saveBtnId: string, saveDisabled: boolean, saveLoading: boolean, saveLabel: string, saveVariant?: 'primary' | 'secondary'
}) {
  return (
    <div className={`${CLS_FX_BETWEEN} pt-0.5`}>
      <button type="button" data-testid={testBtnId} disabled={testDisabled} onClick={onTest} className={CLS_BTN_SECONDARY}>
        {testLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : showTestIcon ? <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" /> : null}
        <span>{testLabel}</span>
      </button>
      <div className="flex flex-wrap items-center gap-1.5">
        {showDraft && <button type="button" data-testid={draftBtnId} disabled={draftDisabled} onClick={onDraft} className={CLS_BTN_DRAFT}>{draftLabel}</button>}
        <SaveActionButton testId={saveBtnId} variant={saveVariant} disabled={saveDisabled} loading={saveLoading} label={saveLabel} />
      </div>
    </div>
  );
}

export function SetupTextField({
  id, testId, inputRef, label, labelCls = CLS_LABEL_SM, labelAction, ariaLabel, type = 'text',
  value, placeholder, autoComplete, size = 'sm', inputClassName, wrapperClassName, onChange,
}: {
  id: string, testId?: string, inputRef?: React.RefObject<HTMLInputElement | null>, label?: React.ReactNode
  labelCls?: string, labelAction?: React.ReactNode, ariaLabel?: string, type?: 'text' | 'url' | 'password'
  value: string, placeholder?: string, autoComplete?: string, size?: 'sm' | 'md'
  inputClassName?: string, wrapperClassName?: string, onChange: (next: string) => void
}) {
  return (
    <div className={wrapperClassName}>
      {(label || labelAction) && (labelAction ? (
        <div className={`${CLS_FX_BETWEEN} mb-1`}>
          <label htmlFor={id} className={labelCls.replace(/\bmb-1\b/, '')}>{label}</label>
          {labelAction}
        </div>
      ) : <label htmlFor={id} className={labelCls}>{label}</label>)}
      <input
        ref={inputRef} id={id} data-testid={testId} type={type} value={value}
        placeholder={placeholder} autoComplete={autoComplete} aria-label={ariaLabel}
        onChange={(e) => onChange(e.target.value)} className={inputClassName ?? (size === 'md' ? CLS_INPUT_MD : CLS_INPUT_SM)}
      />
    </div>
  );
}

export function SetupClearKeyAction({ isEn, badgeEl, testId, disabled, onClear }: {
  isEn: boolean, badgeEl?: React.ReactNode, testId: string, disabled: boolean, onClear: () => void
}) {
  return (
    <div className="inline-flex items-center gap-1.5 shrink-0">
      {badgeEl ?? <span className="text-[10px] text-[var(--success-text)] font-medium whitespace-nowrap">{isEn ? 'Saved' : '已安全保存'}</span>}
      <button type="button" data-testid={testId} disabled={disabled} onClick={onClear} className={CLS_CLEAR_KEY_BTN}>{isEn ? 'Clear' : '清空密钥'}</button>
    </div>
  );
}

export function ModelProfileSelect({
  id, testId, label, labelCls = CLS_LABEL_SM, value, profiles, activeProviderId, modelStatus, isEn, size = 'sm', onChange,
}: {
  id: string, testId: string, label: string, labelCls?: string, value: string
  profiles: ReadonlyArray<ProviderProfileDTO>, activeProviderId: string | null
  modelStatus: ModelOnboardingStatus | null | undefined, isEn: boolean, size?: 'sm' | 'md', onChange: (nextId: string) => void
}) {
  const slots = Object.values(modelStatus?.slots ?? {});
  return (
    <div className="space-y-1">
      <label htmlFor={id} className={labelCls.replace(/\bmb-1\b/, 'block')}>{label}</label>
      <select id={id} data-testid={testId} value={value} onChange={(e) => onChange(e.target.value)} className={size === 'md' ? CLS_INPUT_MD : CLS_INPUT_SM}>
        {profiles.map((p) => {
          const active = p.id === activeProviderId || slots.some((s) => s?.configured && s.providerId === p.id);
          const meta = [active ? (isEn ? 'Active' : '当前生效') : null, p.maskedApiKey || null, p.defaultModel || null].filter(Boolean).join(' · ');
          return <option key={p.id} value={p.id}>{p.label}{meta ? ` (${meta})` : ''}</option>;
        })}
        <option value="__new__">{isEn ? '+ New Profile' : '+ 新建配置'}</option>
      </select>
    </div>
  );
}

export function QuickPathCard({ testId, title, description, onClick, size = 'sm' }: {
  testId: string, title: string, description: string, onClick: () => void, size?: 'sm' | 'md'
}) {
  const cls = size === 'md' ? 'rounded-[8px] px-3 py-2.5' : 'rounded-[6px] px-2.5 py-2';
  return (
    <button type="button" data-testid={testId} onClick={onClick}
      className={`border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--accent)] text-left space-y-0.5 cursor-pointer transition-colors ${cls}`}>
      <span className={`block font-semibold text-[var(--ink)] ${size === 'md' ? 'text-[12px]' : 'text-[11.5px]'}`}>{title}</span>
      <span className={`block text-[var(--ink-secondary)] leading-snug ${size === 'md' ? 'text-[11.5px]' : 'text-[10.5px]'}`}>{description}</span>
    </button>
  );
}

export function DirectTestStatusLine({ res, testId, okText }: { res: TestProviderResponse, testId: string, okText: string }) {
  const ok = Boolean(res.ok && !res.modelMismatch);
  return <p role="status" data-testid={testId} className={`text-[12px] ${ok ? 'text-[var(--success-text)]' : 'text-[var(--danger-text)]'}`}>{ok ? okText : res.message}</p>;
}

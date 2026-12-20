import React from 'react';
import { AlertTriangle, Check, CheckCircle2, Loader2 } from 'lucide-react';
import type {
  ModelOnboardingStatus, ProviderAuthMode, ProviderKind, ProviderProfileDTO,
  SlotBindingMode, TaskModelSlot, TestProviderRequest, TestProviderResponse,
  UpsertProviderRequest,
} from '../domain/apiTypes';

export const DEFAULT_LOCAL_DEPLOY_BASE_URL = 'http://127.0.0.1:8000/v1';
export const DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC = 60;
export const DEFAULT_NPX_MCP_CMD = 'npx -y -p github:archiejc/Fieldnotes-Agents fieldnotes-mcp';

// Shared cobalt + neutral chrome tokens (opaque surfaces, UI sans, zero purple)
export const CLS_BTN_PRIMARY =
  'h-8 px-3.5 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[11.5px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors';
export const CLS_BTN_SECONDARY =
  'h-8 px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-medium text-[var(--ink)] disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors';
export const CLS_BTN_DRAFT =
  'h-8 px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--ink-body)] disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors';
export const CLS_BTN_ACCENT_OUTLINE =
  'min-h-[28px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-medium text-[var(--accent-text)] disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors';
export const CLS_BADGE_OK = 'border border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]';
export const CLS_BADGE_ERR = 'border border-[var(--danger-border)] bg-[var(--danger-tint)] text-[var(--danger-text)]';
export const CLS_BADGE_NEUTRAL = 'border border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)]';
export const CLS_PANEL = 'rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-3.5 space-y-2.5 min-w-0';
export const CLS_RAIL_PANEL = 'rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3 space-y-2 min-w-0';

const VIRTUAL_PROVIDER_ID_RE = /^(?:local:deterministic|env:|cli:|builtin:)/;
const ORDERED_SLOTS: TaskModelSlot[] = ['deep_reasoning', 'fast_extract', 'multimodal_ingest', 'embedding'];

export const isVirtualProviderId = (id: string | null | undefined): boolean =>
  Boolean(id && VIRTUAL_PROVIDER_ID_RE.test(id));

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
  if (!matches.length) return null;
  return (preferredId && matches.find((p) => p.id === preferredId)) || matches[0] || null;
}

export interface AsyncTestResponseGuardInput {
  requestId: number;
  latestRequestId: number;
  requestSnapshotKey: string;
  currentSnapshotKey: string;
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
  profileId?: string | null; kind: ProviderKind | string; googleMode?: 'gemini_api' | 'vertex_adc' | null;
  baseUrl?: string | null; modelId?: string | null; deepModel?: string | null; embedModel?: string | null;
  authMode?: ProviderAuthMode | string | null; apiKeyDraft?: string | null; hasSavedApiKey?: boolean;
  savedCredentialVersion?: number | null; headers?: Record<string, string> | null;
  timeoutSec?: string | number | null; vertexProject?: string | null; vertexLocation?: string | null;
  vertexCredentialsJson?: string | null; hasSavedCredentialsJson?: boolean; envKeyDetected?: boolean;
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
  const savedOrigin = saved.credentialOrigin?.trim().toLowerCase() || normalizeProviderOrigin(saved.baseUrl);
  const targetOrigin = normalizeProviderOrigin(targetBaseUrl);
  return Boolean(savedOrigin && targetOrigin && savedOrigin === targetOrigin);
}

export function resolveAuthModeForRequest(p: {
  kind: ProviderKind; draftApiKey: string; baseUrl?: string | null;
  savedProvider?: Pick<ProviderProfileDTO, 'hasApiKey' | 'baseUrl' | 'credentialOrigin'> | null;
  envKeyDetected?: boolean;
}): ProviderAuthMode {
  if (p.draftApiKey.trim().length > 0) return 'replace';
  if (p.kind === 'gemini_api' && p.envKeyDetected && !p.baseUrl?.trim()) return 'saved';
  if (p.savedProvider?.hasApiKey) {
    return !isUrlBased(p.kind, p.baseUrl) || doesSavedOriginMatch(p.savedProvider, p.baseUrl) ? 'saved' : 'anonymous';
  }
  return 'anonymous';
}

export function buildTestProviderPayload(p: {
  kind: ProviderKind; providerId?: string; baseUrl?: string | null; draftApiKey?: string;
  modelId?: string | null; slot?: TaskModelSlot; timeoutSec?: number; exactModelRequired?: boolean;
  extraConfig?: TestProviderRequest['extraConfig']; savedProvider?: ProviderProfileDTO | null; envKeyDetected?: boolean;
}): TestProviderRequest {
  const draft = (p.draftApiKey ?? '').trim();
  const authMode = resolveAuthModeForRequest({ kind: p.kind, draftApiKey: draft, baseUrl: p.baseUrl, savedProvider: p.savedProvider, envKeyDetected: p.envKeyDetected });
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
  id?: string; kind: ProviderKind; label: string; baseUrl?: string | null; draftApiKey?: string;
  defaultModel?: string | null; timeoutSec?: number; extraConfig?: UpsertProviderRequest['extraConfig'];
  enabled?: boolean; saveAsDraft?: boolean; createNew?: boolean;
  bindSlots?: Partial<Record<TaskModelSlot, string>>; slotModes?: Partial<Record<TaskModelSlot, SlotBindingMode>>;
  savedProvider?: ProviderProfileDTO | null; envKeyDetected?: boolean;
}): UpsertProviderRequest {
  const draft = (p.draftApiKey ?? '').trim();
  const authMode = resolveAuthModeForRequest({ kind: p.kind, draftApiKey: draft, baseUrl: p.baseUrl, savedProvider: p.savedProvider, envKeyDetected: p.envKeyDetected });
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

export interface VertexCredentialsValidationResult {
  valid: boolean; errorZh?: string; errorEn?: string;
}

const VERTEX_RULES: Record<string, { fields: string[]; zh: string; en: string }> = {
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
  kind: ProviderKind; currentSnapshotKey: string;
  testResult: { res: TestProviderResponse; snapshotKey: string } | null;
  savedProfile: ProviderProfileDTO | null; createNew?: boolean; baseUrl?: string | null;
  modelId?: string | null; deepModel?: string | null; embedModel?: string | null;
  draftApiKey?: string | null; vertexProject?: string | null; vertexLocation?: string | null;
  vertexCredentialsJson?: string | null; timeoutSec?: string | number | null;
  envDetected?: ModelOnboardingStatus['envDetected'] | null;
  modelStatusSlots?: ModelOnboardingStatus['slots'] | null;
}

export function evaluateProviderVerificationGate(p: ProviderVerificationGateParams): boolean {
  if (p.kind === 'vertex_adc') {
    const raw = (p.vertexCredentialsJson ?? '').trim();
    if (!validateVertexCredentialsJson(raw).valid) return false;
    if (!p.envDetected?.vertexAdc && !raw && !p.savedProfile?.extraConfig?.hasCredentialsJson) return false;
  }
  if (p.testResult?.snapshotKey === p.currentSnapshotKey && p.testResult.res.ok && p.testResult.res.modelMismatch !== true) {
    return true;
  }
  const prof = p.savedProfile;
  if (p.createNew || !prof || prof.enabled !== true || prof.lastTestOk !== true || p.draftApiKey?.trim() || p.vertexCredentialsJson?.trim()) {
    return false;
  }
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
  reachable: boolean | null; inCatalog: boolean | null; verified: boolean | null; hasAnyStageInfo: boolean;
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

export function ThreeStageBadges({ res, testIdPrefix, isEn }: { res: TestProviderResponse; testIdPrefix: string; isEn: boolean }) {
  const stages = formatThreeStageTestDiagnostics(res);
  if (!stages.hasAnyStageInfo) return null;
  const items = [
    { key: 'reachable', label: isEn ? 'Reachable' : '服务可达', state: stages.reachable },
    { key: 'catalog', label: isEn ? 'In Catalog' : '模型存在', state: stages.inCatalog },
    { key: 'verified', label: isEn ? 'Verified' : '推理/向量验证通过', state: stages.verified },
  ];
  return (
    <div data-testid={`${testIdPrefix}-three-stage`} className="flex flex-wrap items-center gap-1.5 pt-1 text-[10.5px]">
      {items.map((it) => (
        <span key={it.key} className={`px-2 py-0.5 rounded-[4px] ${it.state === true ? `${CLS_BADGE_OK} font-medium` : it.state === false ? `${CLS_BADGE_ERR} font-medium` : CLS_BADGE_NEUTRAL}`}>
          {it.label}: {it.state === true ? '✓' : it.state === false ? '✕' : '–'}
        </span>
      ))}
      {res.requestedModel && res.effectiveModel && res.requestedModel !== res.effectiveModel && (
        <span className="text-[10.5px] text-[var(--tension-text)]">
          {isEn ? `Requested ${res.requestedModel} -> Effective ${res.effectiveModel}` : `请求模型 ${res.requestedModel} -> 实际生效 ${res.effectiveModel}`}
          {res.downgradeReason ? ` (${res.downgradeReason})` : ''}
        </span>
      )}
    </div>
  );
}

export function TestResultBanner({ res, testId, prefix, isEn, title, detail, errorKind }: {
  res: TestProviderResponse; testId: string; prefix: string; isEn: boolean; title?: string; detail?: string; errorKind?: string;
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

export function UnverifiedDraftNotice({ testId = 'unverified-draft-notice', profile, showForce, activeEngineLabel, isEn }: {
  testId?: string; profile: ProviderProfileDTO | null | undefined; showForce: boolean; activeEngineLabel: string; isEn: boolean;
}) {
  const draft = profile?.unverifiedDraft ?? null;
  if (!profile?.hasUnverifiedDraft && !draft && !showForce) return null;
  const summary = [draft?.baseUrl, draft?.defaultModel].filter(Boolean).join(' · ');
  return (
    <div role="status" data-testid={testId} className="rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] px-2.5 py-2 text-[11px] text-[var(--ink-body)] space-y-1">
      <p className="font-medium text-[var(--ink)]">
        {isEn ? `Unverified draft saved separately${summary ? ` (${summary})` : ''}.` : `未验证草稿已单独保存${summary ? `（${summary}）` : ''}。`}
      </p>
      <p className="text-[10.5px] text-[var(--ink-secondary)]">
        {isEn ? `Your currently active working engine (${activeEngineLabel}) stays enabled and undisturbed.` : `当前正在使用的引擎（${activeEngineLabel}）保持启用且未受影响。`}
      </p>
      {draft?.lastTestError && <p className="text-[10.5px] text-[var(--ink-secondary)]">{draft.lastTestError}</p>}
    </div>
  );
}

export function SlotCheckboxRow({ id, slot, title, description, checked, disabled, testId, onChange }: {
  id: string; slot: TaskModelSlot; title: string; description: string; checked: boolean; disabled?: boolean; testId?: string; onChange?: (v: boolean) => void;
}) {
  return (
    <label htmlFor={id} data-testid={testId} className={`flex items-start gap-2 rounded-[6px] border border-[var(--border)] px-3 py-2 ${disabled ? 'bg-[var(--disabled-bg)] text-[var(--disabled-ink)] cursor-not-allowed' : 'bg-[var(--surface)] cursor-pointer'}`}>
      <input id={id} type="checkbox" data-slot={slot} checked={disabled ? false : checked} disabled={disabled} aria-disabled={disabled || undefined} readOnly={disabled} onChange={disabled ? undefined : (e) => onChange?.(e.target.checked)} className="mt-0.5" />
      <span className={disabled ? 'text-[var(--ink-secondary)]' : undefined}>
        <strong className="font-semibold text-[var(--ink)]">{title}</strong> {description}
      </span>
    </label>
  );
}

export function SaveActionButton({ type = 'submit', testId, disabled, loading, label, onClick, variant = 'primary' }: {
  type?: 'button' | 'submit'; testId: string; disabled: boolean; loading: boolean; label: string; onClick?: () => void; variant?: 'primary' | 'secondary';
}) {
  return (
    <button type={type} data-testid={testId} disabled={disabled} onClick={onClick} className={variant === 'primary' ? CLS_BTN_PRIMARY : CLS_BTN_SECONDARY}>
      {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Check className="w-3.5 h-3.5" aria-hidden="true" />}
      <span>{label}</span>
    </button>
  );
}

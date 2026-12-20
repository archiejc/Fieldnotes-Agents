import {
  ALL_TASK_MODEL_SLOTS,
  type CliHarnessId,
  type ModelOnboardingStatus,
  type ProviderKind,
  type TaskModelBindingDTO,
  type TaskModelSlot,
} from './apiTypes';
import { getCliHarnessCompactLabel, isSupportedSidekickCliId, type AppLocale } from './i18n';

export interface AiEngineReadiness {
  engineLabel: string;
  isReady: boolean;
  title: string;
}

export interface EmbeddingDisplayInfo {
  mode: 'external' | 'builtin_keyword_hash' | 'disabled';
  isBuiltinFallback: boolean;
  providerId: string | null;
  providerLabel: string;
  modelId: string;
  displayLabel: string;
  shortLabel: string;
  badgeLabel: string;
  fallbackReason: string | null;
}

export interface CapabilitySourceSummary {
  slot: TaskModelSlot;
  configured: boolean;
  providerId: string | null;
  providerKind: ProviderKind | null;
  serviceLabel: string;
  modelId: string | null;
  isBuiltinFallback: boolean;
}

export interface ActiveConversationEngineResolution {
  configured: boolean;
  isReady: boolean;
  sourceSlot: 'deep_reasoning' | 'fast_extract' | null;
  serviceLabel: string;
  modelId: string | null;
  compactLabel: string;
  shortLabel: string;
  fullLabel: string;
  title: string;
  lastVerifiedAt: string | null;
  lastTestOk: boolean | null;
  requestedModel?: string | null;
  effectiveModel?: string | null;
  downgradeReason?: string | null;
  capabilitySources: Record<TaskModelSlot, CapabilitySourceSummary>;
}

const HARNESS_KIND_PAIRS: ReadonlyArray<readonly [CliHarnessId, ProviderKind]> = [
  ['codex', 'codex_cli'], ['agy', 'antigravity_acp'], ['pi', 'pi_cli'], ['claude', 'claude_cli'], ['dsh', 'dsh_cli'],
];
const harnessIdForKind = (kind?: ProviderKind | null) => HARNESS_KIND_PAIRS.find(([, k]) => k === kind)?.[0] ?? null;
const providerKindForHarness = (id: CliHarnessId) => HARNESS_KIND_PAIRS.find(([h]) => h === id)![1];
const tx = (locale: AppLocale, zh: string, en: string) => (locale === 'en' ? en : zh);
const unreadyLabels = (locale: AppLocale) => ({
  compactLabel: tx(locale, '待配置', 'Setup AI'),
  shortLabel: tx(locale, '配置 AI 引擎', 'Configure AI'),
  fullLabel: tx(locale, '点击配置 AI 引擎', 'Click to configure AI engine'),
});
const readyFallbackLabels = (locale: AppLocale) => ({
  compactLabel: tx(locale, '模型', 'Models'),
  shortLabel: tx(locale, '模型', 'Models'),
  fullLabel: tx(locale, 'AI 引擎与 Agent 设置', 'AI Engine & Agent Setup'),
});
const buildTitle = (label: string, isReady: boolean, locale: AppLocale) =>
  `${tx(locale, 'AI 设置', 'AI Settings')} · ${label} · ${isReady ? tx(locale, '已就绪', 'Ready') : tx(locale, '未连接', 'Not Connected')}`;

function formatEngineLabels(p: {
  providerKind?: ProviderKind | null;
  providerId?: string | null;
  rawLabel?: string | null;
  modelId?: string | null;
  locale: AppLocale;
}) {
  const { providerKind: kind, locale } = p;
  const pid = (p.providerId ?? '').trim();
  const raw = (p.rawLabel ?? '').trim();
  const cleanModel = (p.modelId ?? '').trim();
  const cli = (id: CliHarnessId) => getCliHarnessCompactLabel(id, locale);

  let serviceLabel: string;
  let fullPrefix: string;
  let model = cleanModel;

  if (kind === 'codex_cli' || pid === 'prov-host-codex') {
    serviceLabel = cli('codex');
    fullPrefix = 'OpenAI Codex';
  } else if (pid === 'prov-host-codex-key') {
    serviceLabel = 'Codex';
    fullPrefix = 'OpenAI Codex';
    model = cleanModel || 'gpt-4o';
  } else if (kind === 'antigravity_acp' || pid === 'prov-host-agy' || pid === 'prov-host-agy-gemini') {
    serviceLabel = cli('agy');
    fullPrefix = 'Google Antigravity';
    model = cleanModel || (pid === 'prov-host-agy-gemini' ? 'gemini-4-hydrogen' : '');
  } else if (kind === 'pi_cli' || pid === 'cli:pi' || pid.startsWith('prov-pi-cli')) {
    serviceLabel = fullPrefix = cli('pi');
  } else if (kind === 'claude_cli' || pid === 'prov-host-claude' || pid === 'prov-host-claude-cli' || (kind !== 'openai_compatible' && /anthropic|claude/i.test(raw))) {
    serviceLabel = fullPrefix = cli('claude');
    model = (cleanModel || 'default').replace(/-\d{8}$/, '');
  } else if (kind === 'dsh_cli' || pid === 'cli:dsh') {
    serviceLabel = fullPrefix = cli('dsh');
  } else if (pid === 'prov-host-deepseek' || /deepseek/i.test(raw)) {
    serviceLabel = fullPrefix = 'DeepSeek';
    model = cleanModel || 'deepseek-chat';
  } else if (kind === 'gemini_api' || kind === 'vertex_adc') {
    serviceLabel = kind === 'vertex_adc' ? 'Vertex AI' : 'Gemini';
    fullPrefix = raw || serviceLabel;
  } else {
    serviceLabel = raw || (kind === 'openai_compatible' ? tx(locale, 'OpenAI 接口', 'OpenAI API') : tx(locale, 'AI 引擎', 'AI Engine'));
    fullPrefix = serviceLabel;
  }

  const suffix = model && model !== 'default' ? ` · ${model}` : '';
  return { serviceLabel, compactLabel: serviceLabel, shortLabel: `${serviceLabel}${suffix}`, fullLabel: `${fullPrefix}${suffix}` };
}

function makeEmbeddingInfo(
  locale: AppLocale, mode: EmbeddingDisplayInfo['mode'], providerId: string | null,
  providerLabel: string, modelId: string, fallbackReason: string | null = null,
): EmbeddingDisplayInfo {
  const displayLabel = mode === 'external' && modelId ? `${providerLabel} · ${modelId}` : providerLabel;
  return {
    mode, isBuiltinFallback: mode === 'builtin_keyword_hash', providerId, providerLabel, modelId,
    displayLabel, shortLabel: providerLabel,
    badgeLabel: `${tx(locale, '向量检索', 'Vector Search')} · ${displayLabel}`, fallbackReason,
  };
}

export function resolveEmbeddingDisplay(modelStatus: ModelOnboardingStatus | null | undefined, locale: AppLocale = 'zh'): EmbeddingDisplayInfo {
  const builtinLabel = tx(locale, '离线关键词相似度', 'Offline Keyword Similarity');
  const extDefault = tx(locale, '外部向量模型', 'External Embedding');
  const dto = modelStatus?.embeddingStatus;
  if (dto) {
    return dto.mode === 'external'
      ? makeEmbeddingInfo(locale, 'external', dto.providerId ?? null, dto.providerLabel?.trim() || extDefault, dto.modelId?.trim() || '', dto.fallbackReason ?? null)
      : makeEmbeddingInfo(locale, 'builtin_keyword_hash', dto.providerId ?? 'local:deterministic', builtinLabel, dto.modelId ?? '', dto.fallbackReason ?? null);
  }
  const slot = modelStatus?.slots?.embedding;
  const isExternal = Boolean(
    slot?.configured && slot.providerKind !== 'local_deterministic' && slot.providerId !== 'local:deterministic'
      && !slot.isVirtualFallback && slot.modelId !== 'deterministic-hash-768',
  );
  if (isExternal && slot) {
    const label = slot.providerLabel?.trim() || (slot.providerKind === 'gemini_api' ? 'Gemini' : slot.providerKind === 'vertex_adc' ? 'Vertex AI' : extDefault);
    return makeEmbeddingInfo(locale, 'external', slot.providerId ?? null, label, slot.modelId?.trim() || '');
  }
  if (modelStatus?.localEmbeddingFallback?.enabled === false) {
    return makeEmbeddingInfo(locale, 'disabled', null, tx(locale, '已停用', 'Disabled'), '');
  }
  return makeEmbeddingInfo(locale, 'builtin_keyword_hash', slot?.providerId ?? 'local:deterministic', builtinLabel, slot?.modelId ?? '');
}

function buildCapabilitySources(modelStatus: ModelOnboardingStatus | null | undefined, locale: AppLocale): Record<TaskModelSlot, CapabilitySourceSummary> {
  const embedInfo = resolveEmbeddingDisplay(modelStatus, locale);
  const out = {} as Record<TaskModelSlot, CapabilitySourceSummary>;
  for (const slot of ALL_TASK_MODEL_SLOTS) {
    if (slot === 'embedding') {
      out.embedding = {
        slot, configured: embedInfo.mode !== 'disabled', providerId: embedInfo.providerId,
        providerKind: modelStatus?.slots?.embedding?.providerKind ?? (embedInfo.isBuiltinFallback ? 'local_deterministic' : null),
        serviceLabel: embedInfo.shortLabel, modelId: embedInfo.isBuiltinFallback ? null : embedInfo.modelId || null,
        isBuiltinFallback: embedInfo.isBuiltinFallback,
      };
      continue;
    }
    const b = modelStatus?.slots?.[slot] as TaskModelBindingDTO | undefined;
    const labels = b?.configured
      ? formatEngineLabels({ providerKind: b.providerKind, providerId: b.providerId, rawLabel: b.providerLabel, modelId: b.modelId, locale })
      : null;
    out[slot] = {
      slot, configured: Boolean(b?.configured), providerId: b?.providerId ?? null, providerKind: b?.providerKind ?? null,
      serviceLabel: labels?.serviceLabel ?? tx(locale, '未配置', 'Not Configured'),
      modelId: b?.configured ? b.modelId?.trim() || null : null, isBuiltinFallback: Boolean(b?.isVirtualFallback),
    };
  }
  return out;
}

export function resolveActiveConversationEngine(
  modelStatus: ModelOnboardingStatus | null | undefined,
  modelConfigured?: boolean,
  locale: AppLocale = 'zh',
): ActiveConversationEngineResolution {
  const capabilitySources = buildCapabilitySources(modelStatus, locale);
  const fallbackEngineLabel = tx(locale, 'AI 引擎', 'AI Engine');

  if (!modelStatus) {
    const isReady = Boolean(modelConfigured);
    return {
      configured: isReady, isReady, sourceSlot: null, serviceLabel: fallbackEngineLabel, modelId: null,
      ...(isReady ? readyFallbackLabels(locale) : unreadyLabels(locale)),
      title: buildTitle(fallbackEngineLabel, isReady, locale),
      lastVerifiedAt: null, lastTestOk: null, requestedModel: null, effectiveModel: null, downgradeReason: null,
      capabilitySources,
    };
  }

  const ace = modelStatus.activeConversationEngine;
  const chosenSlot = modelStatus.slots?.deep_reasoning?.configured
    ? modelStatus.slots.deep_reasoning
    : modelStatus.slots?.fast_extract?.configured ? modelStatus.slots.fast_extract : null;
  const activeCliId = modelStatus.activeCliHarnessId && isSupportedSidekickCliId(modelStatus.activeCliHarnessId)
    ? modelStatus.activeCliHarnessId : null;
  const baseConfigured = ace ? Boolean(ace.configured) : Boolean(modelStatus.configured || modelStatus.allSlotsConfigured);
  const effectiveConfigured = baseConfigured && (modelConfigured === undefined ? true : Boolean(modelConfigured));
  const aceHasIdentity = Boolean(
    ace && (ace.providerKind || ace.providerId || (ace.serviceLabel && !/^(?:not\s+configured|ai\s*engine|ai\s*引擎|未配置)$/i.test(ace.serviceLabel.trim()))),
  );

  const c: {
    sourceSlot: 'deep_reasoning' | 'fast_extract' | null; providerId: string | null; providerKind: ProviderKind | null;
    rawLabel: string | null; modelId: string | null; lastVerifiedAt: string | null; lastTestOk: boolean | null;
    requestedModel: string | null; effectiveModel: string | null; downgradeReason: string | null;
  } = ace && (ace.configured || aceHasIdentity)
    ? {
        sourceSlot: ace.sourceSlot ?? null, providerId: ace.providerId ?? null, providerKind: ace.providerKind ?? null,
        rawLabel: ace.serviceLabel ?? null, modelId: (ace.effectiveModel ?? ace.modelId ?? '').trim() || null,
        lastVerifiedAt: ace.lastVerifiedAt ?? null, lastTestOk: ace.lastTestOk ?? null,
        requestedModel: ace.requestedModel ?? null, effectiveModel: ace.effectiveModel ?? null, downgradeReason: ace.downgradeReason ?? null,
      }
    : chosenSlot
      ? {
          sourceSlot: chosenSlot.slot === 'deep_reasoning' ? 'deep_reasoning' : 'fast_extract',
          providerId: chosenSlot.providerId ?? null, providerKind: chosenSlot.providerKind ?? null,
          rawLabel: chosenSlot.providerLabel ?? null, modelId: (chosenSlot.modelId ?? '').trim() || null,
          lastVerifiedAt: modelStatus.providers?.find((p) => p.id === chosenSlot.providerId)?.lastTestedAt ?? null,
          lastTestOk: modelStatus.providers?.find((p) => p.id === chosenSlot.providerId)?.lastTestOk ?? null,
          requestedModel: null, effectiveModel: null, downgradeReason: null,
        }
      : {
          sourceSlot: null, providerId: activeCliId ? `cli:${activeCliId}` : null,
          providerKind: activeCliId ? providerKindForHarness(activeCliId) : null,
          rawLabel: activeCliId ? getCliHarnessCompactLabel(activeCliId, locale) : null,
          modelId: null, lastVerifiedAt: null, lastTestOk: null, requestedModel: null, effectiveModel: null, downgradeReason: null,
        };

  const checkHarnessId = harnessIdForKind(c.providerKind) ?? (!c.providerKind ? activeCliId : null);
  const harness = checkHarnessId && checkHarnessId !== 'pi' ? modelStatus.cliHarnesses?.find((h) => h.id === checkHarnessId) : undefined;
  const isReady = checkHarnessId === 'pi'
    ? Boolean((modelStatus.localDeploy?.healthy || effectiveConfigured) && modelConfigured !== false)
    : checkHarnessId
      ? Boolean((harness ? harness.ready : effectiveConfigured) && effectiveConfigured && modelConfigured !== false)
      : effectiveConfigured;

  const labels = c.providerKind || c.providerId || c.rawLabel
    ? formatEngineLabels({ providerKind: c.providerKind, providerId: c.providerId, rawLabel: c.rawLabel, modelId: c.modelId, locale })
    : { serviceLabel: fallbackEngineLabel, ...(isReady ? readyFallbackLabels(locale) : unreadyLabels(locale)) };
  const active = effectiveConfigured && isReady;

  return {
    configured: effectiveConfigured, isReady: active, sourceSlot: c.sourceSlot, serviceLabel: labels.serviceLabel, modelId: c.modelId,
    ...(active ? { compactLabel: labels.compactLabel, shortLabel: labels.shortLabel, fullLabel: labels.fullLabel } : unreadyLabels(locale)),
    title: buildTitle(labels.serviceLabel, active, locale),
    lastVerifiedAt: c.lastVerifiedAt, lastTestOk: c.lastTestOk,
    requestedModel: c.requestedModel, effectiveModel: c.effectiveModel, downgradeReason: c.downgradeReason,
    capabilitySources,
  };
}

export function resolveAiEngineReadiness(
  modelStatus: ModelOnboardingStatus | null | undefined,
  modelConfigured: boolean,
  locale: AppLocale,
): AiEngineReadiness {
  const r = resolveActiveConversationEngine(modelStatus, modelConfigured, locale);
  return { engineLabel: r.serviceLabel, isReady: r.isReady, title: r.title };
}

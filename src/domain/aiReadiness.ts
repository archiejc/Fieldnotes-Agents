import {
  ALL_TASK_MODEL_SLOTS,
  type CliHarnessId,
  type ModelOnboardingStatus,
  type ProviderKind,
  type TaskModelBindingDTO,
  type TaskModelSlot,
} from './apiTypes';
import {
  getCliHarnessCompactLabel,
  isSupportedSidekickCliId,
  type AppLocale,
} from './i18n';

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

function harnessIdForProviderKind(
  kind: ProviderKind | null | undefined,
): CliHarnessId | null {
  switch (kind) {
    case 'codex_cli':
      return 'codex';
    case 'antigravity_acp':
      return 'agy';
    case 'pi_cli':
      return 'pi';
    case 'claude_cli':
      return 'claude';
    case 'dsh_cli':
      return 'dsh';
    default:
      return null;
  }
}

function providerKindForHarnessId(id: CliHarnessId): ProviderKind {
  switch (id) {
    case 'codex':
      return 'codex_cli';
    case 'agy':
      return 'antigravity_acp';
    case 'pi':
      return 'pi_cli';
    case 'claude':
      return 'claude_cli';
    case 'dsh':
      return 'dsh_cli';
  }
}

function formatEngineLabels(params: {
  providerKind: ProviderKind | null | undefined;
  providerId: string | null | undefined;
  rawLabel: string | null | undefined;
  modelId: string | null | undefined;
  locale: AppLocale;
}): {
  serviceLabel: string;
  compactLabel: string;
  shortLabel: string;
  fullLabel: string;
} {
  const isEn = params.locale === 'en';
  const pid = (params.providerId ?? '').trim();
  const kind = params.providerKind ?? null;
  const rawLabel = (params.rawLabel ?? '').trim();
  const cleanModel = (params.modelId ?? '').trim();

  if (kind === 'codex_cli' || pid === 'prov-host-codex') {
    const serviceLabel = getCliHarnessCompactLabel('codex', params.locale);
    const suffix = cleanModel && cleanModel !== 'default' ? ` · ${cleanModel}` : '';
    return {
      serviceLabel,
      compactLabel: serviceLabel,
      shortLabel: `${serviceLabel}${suffix}`,
      fullLabel: `OpenAI Codex${suffix}`,
    };
  }

  if (pid === 'prov-host-codex-key') {
    const model = cleanModel || 'gpt-4o';
    return {
      serviceLabel: 'Codex',
      compactLabel: 'Codex',
      shortLabel: `Codex · ${model}`,
      fullLabel: `OpenAI Codex · ${model}`,
    };
  }

  if (
    kind === 'antigravity_acp' ||
    pid === 'prov-host-agy' ||
    pid === 'prov-host-agy-gemini'
  ) {
    const serviceLabel = getCliHarnessCompactLabel('agy', params.locale);
    const model =
      cleanModel || (pid === 'prov-host-agy-gemini' ? 'gemini-4-hydrogen' : '');
    const suffix = model && model !== 'default' ? ` · ${model}` : '';
    return {
      serviceLabel,
      compactLabel: serviceLabel,
      shortLabel: `${serviceLabel}${suffix}`,
      fullLabel: `Google Antigravity${suffix}`,
    };
  }

  if (kind === 'pi_cli' || pid === 'cli:pi' || pid.startsWith('prov-pi-cli')) {
    const serviceLabel = getCliHarnessCompactLabel('pi', params.locale);
    const suffix = cleanModel && cleanModel !== 'default' ? ` · ${cleanModel}` : '';
    return {
      serviceLabel,
      compactLabel: serviceLabel,
      shortLabel: `${serviceLabel}${suffix}`,
      fullLabel: `${serviceLabel}${suffix}`,
    };
  }

  if (
    kind === 'claude_cli' ||
    pid === 'prov-host-claude' ||
    pid === 'prov-host-claude-cli' ||
    (kind !== 'openai_compatible' && /anthropic|claude/i.test(rawLabel))
  ) {
    const serviceLabel = getCliHarnessCompactLabel('claude', params.locale);
    const cleanClaude = (cleanModel || 'default').replace(/-\d{8}$/, '');
    const suffix =
      cleanClaude && cleanClaude !== 'default' ? ` · ${cleanClaude}` : '';
    return {
      serviceLabel,
      compactLabel: serviceLabel,
      shortLabel: `${serviceLabel}${suffix}`,
      fullLabel: `${serviceLabel}${suffix}`,
    };
  }

  if (kind === 'dsh_cli' || pid === 'cli:dsh') {
    const serviceLabel = getCliHarnessCompactLabel('dsh', params.locale);
    const suffix = cleanModel && cleanModel !== 'default' ? ` · ${cleanModel}` : '';
    return {
      serviceLabel,
      compactLabel: serviceLabel,
      shortLabel: `${serviceLabel}${suffix}`,
      fullLabel: `${serviceLabel}${suffix}`,
    };
  }

  if (pid === 'prov-host-deepseek' || /deepseek/i.test(rawLabel)) {
    const model = cleanModel || 'deepseek-chat';
    return {
      serviceLabel: 'DeepSeek',
      compactLabel: 'DeepSeek',
      shortLabel: `DeepSeek · ${model}`,
      fullLabel: `DeepSeek · ${model}`,
    };
  }

  if (kind === 'gemini_api' || kind === 'vertex_adc') {
    const serviceLabel = kind === 'vertex_adc' ? 'Vertex AI' : 'Gemini';
    const suffix = cleanModel && cleanModel !== 'default' ? ` · ${cleanModel}` : '';
    const fullPrefix = rawLabel || serviceLabel;
    return {
      serviceLabel,
      compactLabel: serviceLabel,
      shortLabel: `${serviceLabel}${suffix}`,
      fullLabel: `${fullPrefix}${suffix}`,
    };
  }

  const serviceLabel =
    rawLabel ||
    (kind === 'openai_compatible'
      ? isEn
        ? 'OpenAI API'
        : 'OpenAI 接口'
      : isEn
        ? 'AI Engine'
        : 'AI 引擎');
  const suffix = cleanModel && cleanModel !== 'default' ? ` · ${cleanModel}` : '';
  return {
    serviceLabel,
    compactLabel: serviceLabel,
    shortLabel: `${serviceLabel}${suffix}`,
    fullLabel: `${serviceLabel}${suffix}`,
  };
}

function buildReadinessTitle(
  engineLabel: string,
  isReady: boolean,
  locale: AppLocale,
): string {
  const isEn = locale === 'en';
  const statusText = isReady
    ? isEn
      ? 'Ready'
      : '已就绪'
    : isEn
      ? 'Not Connected'
      : '未连接';
  return isEn
    ? `AI Settings · ${engineLabel} · ${statusText}`
    : `AI 设置 · ${engineLabel} · ${statusText}`;
}

export function resolveEmbeddingDisplay(
  modelStatus: ModelOnboardingStatus | null | undefined,
  locale: AppLocale = 'zh',
): EmbeddingDisplayInfo {
  const isEn = locale === 'en';
  const builtinLabel = isEn
    ? 'Offline Keyword Similarity'
    : '离线关键词相似度';

  const dto = modelStatus?.embeddingStatus;
  if (dto) {
    if (dto.mode === 'external') {
      const providerLabel =
        dto.providerLabel?.trim() ||
        (isEn ? 'External Embedding' : '外部向量模型');
      const modelId = dto.modelId?.trim() || '';
      const displayLabel = modelId
        ? `${providerLabel} · ${modelId}`
        : providerLabel;
      return {
        mode: 'external',
        isBuiltinFallback: false,
        providerId: dto.providerId ?? null,
        providerLabel,
        modelId,
        displayLabel,
        shortLabel: providerLabel,
        badgeLabel: isEn
          ? `Vector Search · ${displayLabel}`
          : `向量检索 · ${displayLabel}`,
        fallbackReason: dto.fallbackReason ?? null,
      };
    }

    return {
      mode: 'builtin_keyword_hash',
      isBuiltinFallback: true,
      providerId: dto.providerId ?? 'local:deterministic',
      providerLabel: builtinLabel,
      modelId: dto.modelId ?? '',
      displayLabel: builtinLabel,
      shortLabel: builtinLabel,
      badgeLabel: isEn
        ? `Vector Search · ${builtinLabel}`
        : `向量检索 · ${builtinLabel}`,
      fallbackReason: dto.fallbackReason ?? null,
    };
  }

  const slot = modelStatus?.slots?.embedding;
  const isExternalSlot = Boolean(
    slot &&
      slot.configured &&
      slot.providerKind !== 'local_deterministic' &&
      slot.providerId !== 'local:deterministic' &&
      !slot.isVirtualFallback &&
      slot.modelId !== 'deterministic-hash-768',
  );

  if (isExternalSlot && slot) {
    const providerLabel =
      slot.providerLabel?.trim() ||
      (slot.providerKind === 'gemini_api'
        ? 'Gemini'
        : slot.providerKind === 'vertex_adc'
          ? 'Vertex AI'
          : isEn
            ? 'External Embedding'
            : '外部向量模型');
    const modelId = slot.modelId?.trim() || '';
    const displayLabel = modelId
      ? `${providerLabel} · ${modelId}`
      : providerLabel;
    return {
      mode: 'external',
      isBuiltinFallback: false,
      providerId: slot.providerId ?? null,
      providerLabel,
      modelId,
      displayLabel,
      shortLabel: providerLabel,
      badgeLabel: isEn
        ? `Vector Search · ${displayLabel}`
        : `向量检索 · ${displayLabel}`,
      fallbackReason: null,
    };
  }

  if (modelStatus?.localEmbeddingFallback?.enabled === false) {
    const disabledLabel = isEn ? 'Disabled' : '已停用';
    return {
      mode: 'disabled',
      isBuiltinFallback: false,
      providerId: null,
      providerLabel: disabledLabel,
      modelId: '',
      displayLabel: disabledLabel,
      shortLabel: disabledLabel,
      badgeLabel: isEn
        ? `Vector Search · ${disabledLabel}`
        : `向量检索 · ${disabledLabel}`,
      fallbackReason: null,
    };
  }

  return {
    mode: 'builtin_keyword_hash',
    isBuiltinFallback: true,
    providerId: slot?.providerId ?? 'local:deterministic',
    providerLabel: builtinLabel,
    modelId: slot?.modelId ?? '',
    displayLabel: builtinLabel,
    shortLabel: builtinLabel,
    badgeLabel: isEn
      ? `Vector Search · ${builtinLabel}`
      : `向量检索 · ${builtinLabel}`,
    fallbackReason: null,
  };
}

function buildCapabilitySources(
  modelStatus: ModelOnboardingStatus | null | undefined,
  locale: AppLocale,
): Record<TaskModelSlot, CapabilitySourceSummary> {
  const isEn = locale === 'en';
  const embedInfo = resolveEmbeddingDisplay(modelStatus, locale);
  const out = {} as Record<TaskModelSlot, CapabilitySourceSummary>;

  for (const slot of ALL_TASK_MODEL_SLOTS) {
    if (slot === 'embedding') {
      const embedSlot = modelStatus?.slots?.embedding;
      out.embedding = {
        slot: 'embedding',
        configured: embedInfo.mode !== 'disabled',
        providerId: embedInfo.providerId,
        providerKind:
          embedSlot?.providerKind ??
          (embedInfo.isBuiltinFallback ? 'local_deterministic' : null),
        serviceLabel: embedInfo.shortLabel,
        modelId: embedInfo.isBuiltinFallback ? null : embedInfo.modelId || null,
        isBuiltinFallback: embedInfo.isBuiltinFallback,
      };
      continue;
    }

    const binding = modelStatus?.slots?.[slot] as TaskModelBindingDTO | undefined;
    const labels = binding?.configured
      ? formatEngineLabels({
          providerKind: binding.providerKind,
          providerId: binding.providerId,
          rawLabel: binding.providerLabel,
          modelId: binding.modelId,
          locale,
        })
      : null;

    out[slot] = {
      slot,
      configured: Boolean(binding?.configured),
      providerId: binding?.providerId ?? null,
      providerKind: binding?.providerKind ?? null,
      serviceLabel: labels?.serviceLabel ?? (isEn ? 'Not Configured' : '未配置'),
      modelId: binding?.configured ? binding.modelId?.trim() || null : null,
      isBuiltinFallback: Boolean(binding?.isVirtualFallback),
    };
  }

  return out;
}

export function resolveActiveConversationEngine(
  modelStatus: ModelOnboardingStatus | null | undefined,
  modelConfigured?: boolean,
  locale: AppLocale = 'zh',
): ActiveConversationEngineResolution {
  const isEn = locale === 'en';
  const capabilitySources = buildCapabilitySources(modelStatus, locale);
  const fallbackEngineLabel = isEn ? 'AI Engine' : 'AI 引擎';

  if (!modelStatus) {
    const isReady = Boolean(modelConfigured);
    return {
      configured: isReady,
      isReady,
      sourceSlot: null,
      serviceLabel: fallbackEngineLabel,
      modelId: null,
      compactLabel: isReady
        ? isEn
          ? 'Models'
          : '模型'
        : isEn
          ? 'Setup AI'
          : '待配置',
      shortLabel: isReady
        ? isEn
          ? 'Models'
          : '模型'
        : isEn
          ? 'Configure AI'
          : '配置 AI 引擎',
      fullLabel: isReady
        ? isEn
          ? 'AI Engine & Agent Setup'
          : 'AI 引擎与 Agent 设置'
        : isEn
          ? 'Click to configure AI engine'
          : '点击配置 AI 引擎',
      title: buildReadinessTitle(fallbackEngineLabel, isReady, locale),
      lastVerifiedAt: null,
      lastTestOk: null,
      requestedModel: null,
      effectiveModel: null,
      downgradeReason: null,
      capabilitySources,
    };
  }

  const ace = modelStatus.activeConversationEngine;
  const deepSlot = modelStatus.slots?.deep_reasoning?.configured
    ? modelStatus.slots.deep_reasoning
    : null;
  const fastSlot =
    !deepSlot && modelStatus.slots?.fast_extract?.configured
      ? modelStatus.slots.fast_extract
      : null;
  const chosenSlot = deepSlot ?? fastSlot;

  const activeCliId =
    modelStatus.activeCliHarnessId &&
    isSupportedSidekickCliId(modelStatus.activeCliHarnessId)
      ? modelStatus.activeCliHarnessId
      : null;

  const baseConfigured = ace
    ? Boolean(ace.configured)
    : Boolean(modelStatus.configured || modelStatus.allSlotsConfigured);
  const effectiveConfigured =
    baseConfigured && (modelConfigured === undefined ? true : Boolean(modelConfigured));

  let sourceSlot: 'deep_reasoning' | 'fast_extract' | null = null;
  let providerId: string | null = null;
  let providerKind: ProviderKind | null = null;
  let rawLabel: string | null = null;
  let modelId: string | null = null;
  let lastVerifiedAt: string | null = null;
  let lastTestOk: boolean | null = null;
  let requestedModel: string | null = null;
  let effectiveModel: string | null = null;
  let downgradeReason: string | null = null;

  const aceHasIdentity = Boolean(
    ace &&
      (ace.providerKind ||
        ace.providerId ||
        (ace.serviceLabel &&
          !/^(?:not\s+configured|ai\s*engine|ai\s*引擎|未配置)$/i.test(
            ace.serviceLabel.trim(),
          ))),
  );

  if (ace && (ace.configured || aceHasIdentity)) {
    sourceSlot = ace.sourceSlot ?? null;
    providerId = ace.providerId ?? null;
    providerKind = ace.providerKind ?? null;
    rawLabel = ace.serviceLabel ?? null;
    requestedModel = ace.requestedModel ?? null;
    effectiveModel = ace.effectiveModel ?? null;
    downgradeReason = ace.downgradeReason ?? null;
    modelId = (ace.effectiveModel ?? ace.modelId ?? '').trim() || null;
    lastVerifiedAt = ace.lastVerifiedAt ?? null;
    lastTestOk = ace.lastTestOk ?? null;
  } else if (chosenSlot) {
    sourceSlot = chosenSlot.slot === 'deep_reasoning' ? 'deep_reasoning' : 'fast_extract';
    providerId = chosenSlot.providerId ?? null;
    providerKind = chosenSlot.providerKind ?? null;
    rawLabel = chosenSlot.providerLabel ?? null;
    modelId = (chosenSlot.modelId ?? '').trim() || null;
    const matchedProfile = modelStatus.providers?.find(
      (p) => p.id === chosenSlot.providerId,
    );
    lastVerifiedAt = matchedProfile?.lastTestedAt ?? null;
    lastTestOk = matchedProfile?.lastTestOk ?? null;
  } else if (activeCliId) {
    sourceSlot = null;
    providerId = `cli:${activeCliId}`;
    providerKind = providerKindForHarnessId(activeCliId);
    rawLabel = getCliHarnessCompactLabel(activeCliId, locale);
  }

  let isReady = effectiveConfigured;
  const harnessIdFromEngine = harnessIdForProviderKind(providerKind);
  if (harnessIdFromEngine) {
    if (harnessIdFromEngine === 'pi') {
      isReady = Boolean(
        (modelStatus.localDeploy?.healthy || effectiveConfigured) &&
          modelConfigured !== false,
      );
    } else {
      const harness = modelStatus.cliHarnesses?.find(
        (h) => h.id === harnessIdFromEngine,
      );
      isReady = Boolean(
        (harness ? harness.ready : effectiveConfigured) &&
          effectiveConfigured &&
          modelConfigured !== false,
      );
    }
  } else if (!providerKind && activeCliId) {
    if (activeCliId === 'pi') {
      isReady = Boolean(
        (modelStatus.localDeploy?.healthy || effectiveConfigured) &&
          modelConfigured !== false,
      );
    } else {
      const harness = modelStatus.cliHarnesses?.find((h) => h.id === activeCliId);
      isReady = Boolean(
        (harness ? harness.ready : effectiveConfigured) &&
          effectiveConfigured &&
          modelConfigured !== false,
      );
    }
  }

  const labels =
    providerKind || providerId || rawLabel
      ? formatEngineLabels({
          providerKind,
          providerId,
          rawLabel,
          modelId,
          locale,
        })
      : {
          serviceLabel: fallbackEngineLabel,
          compactLabel: isReady
            ? isEn
              ? 'Models'
              : '模型'
            : isEn
              ? 'Setup AI'
              : '待配置',
          shortLabel: isReady
            ? isEn
              ? 'Models'
              : '模型'
            : isEn
              ? 'Configure AI'
              : '配置 AI 引擎',
          fullLabel: isReady
            ? isEn
              ? 'AI Engine & Agent Setup'
              : 'AI 引擎与 Agent 设置'
            : isEn
              ? 'Click to configure AI engine'
              : '点击配置 AI 引擎',
        };

  if (!effectiveConfigured || !isReady) {
    return {
      configured: effectiveConfigured,
      isReady: false,
      sourceSlot,
      serviceLabel: labels.serviceLabel,
      modelId,
      compactLabel: isEn ? 'Setup AI' : '待配置',
      shortLabel: isEn ? 'Configure AI' : '配置 AI 引擎',
      fullLabel: isEn ? 'Click to configure AI engine' : '点击配置 AI 引擎',
      title: buildReadinessTitle(labels.serviceLabel, false, locale),
      lastVerifiedAt,
      lastTestOk,
      requestedModel,
      effectiveModel,
      downgradeReason,
      capabilitySources,
    };
  }

  return {
    configured: true,
    isReady: true,
    sourceSlot,
    serviceLabel: labels.serviceLabel,
    modelId,
    compactLabel: labels.compactLabel,
    shortLabel: labels.shortLabel,
    fullLabel: labels.fullLabel,
    title: buildReadinessTitle(labels.serviceLabel, true, locale),
    lastVerifiedAt,
    lastTestOk,
    requestedModel,
    effectiveModel,
    downgradeReason,
    capabilitySources,
  };
}

export function resolveAiEngineReadiness(
  modelStatus: ModelOnboardingStatus | null | undefined,
  modelConfigured: boolean,
  locale: AppLocale,
): AiEngineReadiness {
  const resolved = resolveActiveConversationEngine(
    modelStatus,
    modelConfigured,
    locale,
  );
  return {
    engineLabel: resolved.serviceLabel,
    isReady: resolved.isReady,
    title: resolved.title,
  };
}

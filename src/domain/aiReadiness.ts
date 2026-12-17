import type { ModelOnboardingStatus } from './apiTypes';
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

export function resolveAiEngineReadiness(
  modelStatus: ModelOnboardingStatus | null | undefined,
  modelConfigured: boolean,
  locale: AppLocale,
): AiEngineReadiness {
  const isEn = locale === 'en';
  let engineLabel = isEn ? 'AI Engine' : 'AI 引擎';
  let isReady = Boolean(modelConfigured);

  if (modelStatus) {
    const activeId =
      modelStatus.activeCliHarnessId &&
      isSupportedSidekickCliId(modelStatus.activeCliHarnessId)
        ? modelStatus.activeCliHarnessId
        : null;
    const slot = modelStatus.slots?.deep_reasoning?.configured
      ? modelStatus.slots.deep_reasoning
      : modelStatus.slots?.fast_extract?.configured
        ? modelStatus.slots.fast_extract
        : null;

    if (activeId) {
      engineLabel = getCliHarnessCompactLabel(activeId, locale);
      if (activeId === 'pi') {
        isReady = Boolean(
          modelStatus.localDeploy?.healthy || modelStatus.configured,
        );
      } else {
        const harness = modelStatus.cliHarnesses?.find((h) => h.id === activeId);
        isReady = Boolean(harness ? harness.ready : modelStatus.configured);
      }
    } else if (slot?.providerKind === 'codex_cli') {
      engineLabel = getCliHarnessCompactLabel('codex', locale);
      isReady = Boolean(modelStatus.configured);
    } else if (slot?.providerKind === 'antigravity_acp') {
      engineLabel = getCliHarnessCompactLabel('agy', locale);
      isReady = Boolean(modelStatus.configured);
    } else if (slot?.providerKind === 'pi_cli') {
      engineLabel = getCliHarnessCompactLabel('pi', locale);
      isReady = Boolean(
        modelStatus.localDeploy?.healthy || modelStatus.configured,
      );
    } else if (slot?.providerKind === 'claude_cli') {
      engineLabel = getCliHarnessCompactLabel('claude', locale);
      isReady = Boolean(modelStatus.configured);
    } else if (slot?.providerKind === 'dsh_cli') {
      engineLabel = getCliHarnessCompactLabel('dsh', locale);
      isReady = Boolean(modelStatus.configured);
    } else if (
      slot?.providerKind === 'gemini_api' ||
      slot?.providerKind === 'vertex_adc'
    ) {
      engineLabel = 'Gemini';
      isReady = Boolean(modelStatus.configured);
    } else if (slot?.providerKind === 'openai_compatible') {
      engineLabel =
        slot.providerLabel || (isEn ? 'OpenAI API' : 'OpenAI 接口');
      isReady = Boolean(modelStatus.configured);
    } else {
      isReady = Boolean(
        modelStatus.configured || modelStatus.allSlotsConfigured,
      );
    }
  }

  const statusText = isReady
    ? isEn
      ? 'Ready'
      : '已就绪'
    : isEn
      ? 'Not Connected'
      : '未连接';
  const title = isEn
    ? `AI Settings · ${engineLabel} · ${statusText}`
    : `AI 设置 · ${engineLabel} · ${statusText}`;

  return { engineLabel, isReady, title };
}

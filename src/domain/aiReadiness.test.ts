import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ModelOnboardingStatus } from './apiTypes';
import {
  resolveActiveConversationEngine,
  resolveAiEngineReadiness,
  resolveEmbeddingDisplay,
} from './aiReadiness';
import { formatActiveEngineSummary } from '../components/AgentRail';
import { getTopNavSettingsInfo } from '../components/TopNav';

function buildBaseStatus(
  overrides: Partial<ModelOnboardingStatus> = {},
): ModelOnboardingStatus {
  return {
    configured: true,
    allSlotsConfigured: false,
    activeCliHarnessId: null,
    cliHarnesses: [],
    slots: {
      multimodal_ingest: {
        slot: 'multimodal_ingest',
        providerId: null,
        providerKind: null,
        providerLabel: null,
        modelId: null,
        configured: false,
      },
      fast_extract: {
        slot: 'fast_extract',
        providerId: null,
        providerKind: null,
        providerLabel: null,
        modelId: null,
        configured: false,
      },
      deep_reasoning: {
        slot: 'deep_reasoning',
        providerId: null,
        providerKind: null,
        providerLabel: null,
        modelId: null,
        configured: false,
      },
      embedding: {
        slot: 'embedding',
        providerId: 'local:deterministic',
        providerKind: 'local_deterministic',
        providerLabel: 'Local Deterministic Hash (768-d)',
        modelId: 'deterministic-hash-768',
        configured: true,
        bindingMode: 'auto',
        isVirtualFallback: true,
      },
    },
    providers: [],
    codexCli: {
      installed: false,
      loggedIn: false,
      authMode: 'none',
      statusText: 'Not checked',
      eligibleSlots: ['fast_extract', 'deep_reasoning'],
      loginHint: '',
    },
    envDetected: {
      geminiApiKey: false,
      openaiApiKey: false,
      vertexAdc: false,
    },
    complianceNotice: {
      headline: '',
      summary: '',
      prohibitedChannelWarning: '',
      recommendedChannels: [],
    },
    ...overrides,
  };
}

describe('Wave 2 — Unified Conversation Engine Priority & Embedding Display (B30 / B16)', () => {
  it('prefers modelStatus.activeConversationEngine when present across all callers', () => {
    const status = buildBaseStatus({
      configured: true,
      activeCliHarnessId: 'pi',
      activeConversationEngine: {
        configured: true,
        sourceSlot: 'deep_reasoning',
        providerId: 'prov-gemini-main',
        providerKind: 'gemini_api',
        serviceLabel: 'Google Gemini',
        modelId: 'gemini-4-hydrogen',
        lastVerifiedAt: '2026-12-16T08:00:00.000Z',
        lastTestOk: true,
        requestedModel: 'gemini-4-hydrogen',
        effectiveModel: 'gemini-4-hydrogen',
        downgradeReason: null,
      },
      slots: {
        ...buildBaseStatus().slots,
        fast_extract: {
          slot: 'fast_extract',
          providerId: 'cli:pi',
          providerKind: 'pi_cli',
          providerLabel: 'Local Deploy',
          modelId: 'qwen2.5:7b',
          configured: true,
        },
        deep_reasoning: {
          slot: 'deep_reasoning',
          providerId: 'prov-gemini-main',
          providerKind: 'gemini_api',
          providerLabel: 'Google Gemini',
          modelId: 'gemini-4-hydrogen',
          configured: true,
        },
      },
    });

    const resEn = resolveActiveConversationEngine(status, true, 'en');
    assert.equal(resEn.configured, true);
    assert.equal(resEn.isReady, true);
    assert.equal(resEn.sourceSlot, 'deep_reasoning');
    assert.equal(resEn.serviceLabel, 'Gemini');
    assert.equal(resEn.compactLabel, 'Gemini');
    assert.equal(resEn.shortLabel, 'Gemini · gemini-4-hydrogen');
    assert.equal(resEn.lastVerifiedAt, '2026-12-16T08:00:00.000Z');
    assert.equal(resEn.lastTestOk, true);

    const readinessEn = resolveAiEngineReadiness(status, true, 'en');
    const navEn = getTopNavSettingsInfo(status, true, true);
    const railEn = formatActiveEngineSummary(status, 'en');
    assert.equal(readinessEn.engineLabel, 'Gemini');
    assert.equal(navEn.engineLabel, 'Gemini');
    assert.equal(railEn.compactLabel, 'Gemini');
    assert.equal(railEn.shortLabel, 'Gemini · gemini-4-hydrogen');
  });

  it('prioritizes deep_reasoning -> fast_extract when activeConversationEngine is omitted (mixed local fast + cloud deep)', () => {
    const mixedStatus = buildBaseStatus({
      configured: true,
      activeCliHarnessId: 'pi',
      slots: {
        ...buildBaseStatus().slots,
        fast_extract: {
          slot: 'fast_extract',
          providerId: 'cli:pi',
          providerKind: 'pi_cli',
          providerLabel: 'Local Deploy',
          modelId: 'qwen2.5:7b',
          configured: true,
        },
        deep_reasoning: {
          slot: 'deep_reasoning',
          providerId: 'prov-host-deepseek',
          providerKind: 'openai_compatible',
          providerLabel: 'DeepSeek',
          modelId: 'deepseek-reasoner',
          configured: true,
        },
      },
    });

    const zhReadiness = resolveAiEngineReadiness(mixedStatus, true, 'zh');
    const zhNav = getTopNavSettingsInfo(mixedStatus, true, false);
    const zhRail = formatActiveEngineSummary(mixedStatus, 'zh');
    assert.equal(zhReadiness.engineLabel, 'DeepSeek');
    assert.equal(zhNav.engineLabel, 'DeepSeek');
    assert.equal(zhRail.compactLabel, 'DeepSeek');
    assert.equal(zhRail.shortLabel, 'DeepSeek · deepseek-reasoner');

    // When deep_reasoning is unconfigured, falls back consistently to fast_extract (Local Deploy)
    const fastOnlyStatus = buildBaseStatus({
      configured: true,
      activeCliHarnessId: 'pi',
      slots: {
        ...buildBaseStatus().slots,
        fast_extract: {
          slot: 'fast_extract',
          providerId: 'cli:pi',
          providerKind: 'pi_cli',
          providerLabel: 'Local Deploy',
          modelId: 'qwen2.5:7b',
          configured: true,
        },
      },
      localDeploy: {
        serviceName: 'Kapitsa',
        baseUrl: 'http://127.0.0.1:8000/v1',
        autoDetectedBaseUrl: 'http://127.0.0.1:8000/v1',
        isCustomBaseUrl: false,
        hasApiKey: false,
        maskedApiKey: null,
        defaultModel: 'qwen2.5:7b',
        autoDetectedModel: 'qwen2.5:7b',
        availableModels: ['qwen2.5:7b'],
        reachable: true,
        healthy: true,
        probeKind: 'openai_models',
        configSource: 'kapitsa_default',
        timeoutSec: 60,
        statusText: 'Online',
      },
    });

    const enReadiness = resolveAiEngineReadiness(fastOnlyStatus, true, 'en');
    const enNav = getTopNavSettingsInfo(fastOnlyStatus, true, true);
    const enRail = formatActiveEngineSummary(fastOnlyStatus, 'en');
    assert.equal(enReadiness.engineLabel, 'Local Deploy');
    assert.equal(enNav.engineLabel, 'Local Deploy');
    assert.equal(enRail.compactLabel, 'Local Deploy');
    assert.equal(enRail.shortLabel, 'Local Deploy · qwen2.5:7b');
  });

  it('keeps Antigravity Gemini and Codex CLI consistent between TopBar and AgentRail and respects CLI readiness', () => {
    const agyStatus = buildBaseStatus({
      configured: true,
      slots: {
        ...buildBaseStatus().slots,
        deep_reasoning: {
          slot: 'deep_reasoning',
          providerId: 'prov-host-agy-gemini',
          providerKind: 'gemini_api',
          providerLabel: 'Google Antigravity (Gemini)',
          modelId: 'gemini-4-hydrogen',
          configured: true,
        },
      },
    });

    assert.equal(resolveAiEngineReadiness(agyStatus, true, 'zh').engineLabel, 'Antigravity');
    assert.equal(formatActiveEngineSummary(agyStatus, 'zh').compactLabel, 'Antigravity');
    assert.equal(
      formatActiveEngineSummary(agyStatus, 'zh').shortLabel,
      'Antigravity · gemini-4-hydrogen',
    );

    const unreadyCliStatus = buildBaseStatus({
      configured: false,
      activeCliHarnessId: 'codex',
      cliHarnesses: [
        {
          id: 'codex',
          providerKind: 'codex_cli',
          displayName: 'Codex',
          binaryName: 'codex',
          binaryPath: null,
          installed: true,
          loggedIn: false,
          ready: false,
          authMode: 'none',
          statusText: 'Not logged in',
          loginHint: 'Run codex login',
          eligibleSlots: ['fast_extract', 'deep_reasoning'],
        },
      ],
      slots: {} as never,
    });

    const cliReadiness = resolveAiEngineReadiness(unreadyCliStatus, true, 'en');
    const cliRail = formatActiveEngineSummary(unreadyCliStatus, 'en');
    assert.equal(cliReadiness.isReady, false);
    assert.equal(cliReadiness.title, 'AI Settings · Codex · Not Connected');
    assert.equal(cliRail.configured, false);
  });

  it('surfaces effectiveModel & downgradeReason and truthful capabilitySources + resolveEmbeddingDisplay (B16)', () => {
    const builtinStatus = buildBaseStatus({
      embeddingStatus: {
        mode: 'builtin_keyword_hash',
        providerId: null,
        providerLabel: 'Builtin Keyword Similarity',
        modelId: 'deterministic-hash-768',
        spaceId: 'local:deterministic-768',
        dimensions: 768,
        fallbackReason: 'No external embedding provider bound',
      },
      activeConversationEngine: {
        configured: true,
        sourceSlot: 'deep_reasoning',
        providerId: 'cli:dsh',
        providerKind: 'dsh_cli',
        serviceLabel: 'DeepSeek Harness',
        modelId: 'deepseek-reasoner',
        requestedModel: 'deepseek-reasoner',
        effectiveModel: 'deepseek-chat',
        downgradeReason: 'CLI defaulted to deepseek-chat',
        lastVerifiedAt: '2026-12-16T09:30:00.000Z',
        lastTestOk: true,
      },
    });

    const embedZh = resolveEmbeddingDisplay(builtinStatus, 'zh');
    const embedEn = resolveEmbeddingDisplay(builtinStatus, 'en');
    assert.equal(embedZh.isBuiltinFallback, true);
    assert.equal(embedZh.displayLabel, '离线关键词相似度');
    assert.doesNotMatch(embedZh.badgeLabel, /deterministic-hash-768/);
    assert.equal(embedEn.isBuiltinFallback, true);
    assert.equal(embedEn.displayLabel, 'Offline Keyword Similarity');
    assert.doesNotMatch(embedEn.badgeLabel, /deterministic-hash-768/);

    const resolved = resolveActiveConversationEngine(builtinStatus, true, 'en');
    assert.equal(resolved.effectiveModel, 'deepseek-chat');
    assert.equal(resolved.requestedModel, 'deepseek-reasoner');
    assert.equal(resolved.downgradeReason, 'CLI defaulted to deepseek-chat');
    assert.equal(resolved.capabilitySources.embedding.isBuiltinFallback, true);
    assert.equal(
      resolved.capabilitySources.embedding.serviceLabel,
      'Offline Keyword Similarity',
    );

    const externalEmbedStatus = buildBaseStatus({
      embeddingStatus: {
        mode: 'external',
        providerId: 'prov-gemini-main',
        providerLabel: 'Google Gemini',
        modelId: 'gemini-embedding-2',
        spaceId: 'gemini-embedding-2',
        dimensions: 768,
        fallbackReason: null,
      },
    });
    const extEn = resolveEmbeddingDisplay(externalEmbedStatus, 'en');
    assert.equal(extEn.isBuiltinFallback, false);
    assert.equal(extEn.mode, 'external');
    assert.equal(extEn.displayLabel, 'Google Gemini · gemini-embedding-2');
    assert.equal(extEn.badgeLabel, 'Vector Search · Google Gemini · gemini-embedding-2');
  });
});

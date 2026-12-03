import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import {
  ALL_TASK_MODEL_SLOTS,
  type CodexCliStatus,
  type GoogleComplianceNotice,
  type ModelOnboardingStatus,
  type TaskModelSlot,
  type TestProviderRequest,
  type TestProviderResponse,
  type UpdateBindingsRequest,
  type UpsertProviderRequest,
} from '../domain/apiTypes';
import {
  getCodexStatus,
  testModelProvider,
  updateModelBindings,
  upsertModelProvider,
} from '../api/client';

export type SetupChannelTab = 'google' | 'codex_cli' | 'openai_compatible';

export interface SidekickModelSetupCardProps {
  modelStatus: ModelOnboardingStatus | null;
  requiredSlot?: TaskModelSlot | null;
  defaultChannel?: SetupChannelTab;
  onStatusUpdated?: (nextStatus: ModelOnboardingStatus) => void;
  onCheckCodexStatus?: () => Promise<CodexCliStatus>;
  onUpsertProvider?: (req: UpsertProviderRequest) => Promise<ModelOnboardingStatus>;
  onUpdateBindings?: (req: UpdateBindingsRequest) => Promise<ModelOnboardingStatus>;
  onTestProvider?: (req: TestProviderRequest) => Promise<TestProviderResponse>;
  onClose?: () => void;
}

const SLOT_META: Record<
  TaskModelSlot,
  { title: string; zhTitle: string; description: string; suggestedModel: string }
> = {
  multimodal_ingest: {
    title: 'Multimodal Ingest',
    zhTitle: '多模态切片',
    description: 'Stage 01 native PDF, audio, photo & video slicing',
    suggestedModel: 'gemini-2.5-flash',
  },
  fast_extract: {
    title: 'Fast Extract',
    zhTitle: '快速抽取',
    description: 'Hybrid scoping, base KG extraction & graph curation',
    suggestedModel: 'gemini-2.5-flash',
  },
  deep_reasoning: {
    title: 'Deep Reasoning',
    zhTitle: '深度推理',
    description: 'Stage 02 3-lens induction, tensions & synthesis',
    suggestedModel: 'gemini-2.5-pro',
  },
  embedding: {
    title: 'Embedding (768d)',
    zhTitle: '向量嵌入',
    description: 'Cross-modal co-reference & pgvector similarity',
    suggestedModel: 'gemini-embedding-001',
  },
};

const DEFAULT_COMPLIANCE_NOTICE: GoogleComplianceNotice = {
  headline: 'Google Official Subscription & OAuth Compliance Notice',
  summary:
    'Bind official Gemini developer or enterprise channels for Stage 01–03 tasks.',
  prohibitedChannelWarning:
    'Personal consumer Google One AI Pro / AI Ultra subscriptions migrated to Google’s closed `agy` OAuth flow. Third-party wrapping or extraction of personal consumer `agy` OAuth tokens violates Clause 6 (account suspension risk / 严禁第三方包裹个人版 Google One AI Pro/Ultra `agy` OAuth 凭据以防封号).',
  recommendedChannels: [
    'Google AI Studio API Key (Free / Pay-as-you-go)',
    'Vertex AI ADC (gcloud auth application-default login)',
    'Google Cloud Credits bundled with AI Ultra / Enterprise',
  ],
};

const DEFAULT_CODEX_STATUS: CodexCliStatus = {
  installed: false,
  loggedIn: false,
  authMode: 'unknown',
  statusText: 'Click "Check Codex Status" to probe local `codex login status`.',
  eligibleSlots: ['fast_extract', 'deep_reasoning'],
  loginHint: 'Run `codex login` in your terminal to authenticate your ChatGPT Plus/Pro session.',
};

function isProviderEligibleForSlot(
  provider: { kind: string; eligibleSlots?: ReadonlyArray<TaskModelSlot> },
  slot: TaskModelSlot,
): boolean {
  if (
    provider.kind === 'codex_cli' &&
    (slot === 'multimodal_ingest' || slot === 'embedding')
  ) {
    return false;
  }
  if (Array.isArray(provider.eligibleSlots) && provider.eligibleSlots.length > 0) {
    return provider.eligibleSlots.includes(slot);
  }
  return true;
}

export function SidekickModelSetupCard({
  modelStatus,
  requiredSlot = null,
  defaultChannel = 'google',
  onStatusUpdated,
  onCheckCodexStatus,
  onUpsertProvider,
  onUpdateBindings,
  onTestProvider,
  onClose,
}: SidekickModelSetupCardProps) {
  const [activeChannel, setActiveChannel] = useState<SetupChannelTab>(defaultChannel);
  const [googleMode, setGoogleMode] = useState<'gemini_api' | 'vertex_adc'>('gemini_api');

  // Google AI Studio & Vertex ADC form state
  const [geminiApiKey, setGeminiApiKey] = useState('');
  const [geminiChatModel, setGeminiChatModel] = useState('gemini-2.5-flash');
  const [geminiDeepModel, setGeminiDeepModel] = useState('gemini-2.5-pro');
  const [geminiEmbedModel, setGeminiEmbedModel] = useState('gemini-embedding-001');
  const [vertexProject, setVertexProject] = useState('');
  const [vertexLocation, setVertexLocation] = useState('us-central1');
  const [vertexCredentialsJson, setVertexCredentialsJson] = useState('');

  // Codex CLI state
  const [codexStatus, setCodexStatus] = useState<CodexCliStatus>(
    modelStatus?.codexCli ?? DEFAULT_CODEX_STATUS,
  );
  const [checkingCodex, setCheckingCodex] = useState(false);
  const [codexModel, setCodexModel] = useState('gpt-5-codex');
  const [codexBindFast, setCodexBindFast] = useState(true);
  const [codexBindDeep, setCodexBindDeep] = useState(true);

  // OpenAI-Compatible form state
  const [oaiLabel, setOaiLabel] = useState('OpenAI-Compatible API');
  const [oaiBaseUrl, setOaiBaseUrl] = useState('https://api.openai.com/v1');
  const [oaiApiKey, setOaiApiKey] = useState('');
  const [oaiModel, setOaiModel] = useState('gpt-4o');
  const [oaiEmbedModel, setOaiEmbedModel] = useState('text-embedding-3-small');
  const [oaiSlots, setOaiSlots] = useState<Record<TaskModelSlot, boolean>>({
    multimodal_ingest: false,
    fast_extract: true,
    deep_reasoning: true,
    embedding: false,
  });

  // 4-slot manual binding matrix state
  const buildInitialSlotDrafts = (status: ModelOnboardingStatus | null) => {
    const map = {} as Record<
      TaskModelSlot,
      { providerId: string; modelId: string }
    >;
    for (const slot of ALL_TASK_MODEL_SLOTS) {
      const b = status?.slots?.[slot];
      map[slot] = {
        providerId: b?.providerId ?? '',
        modelId: b?.modelId ?? SLOT_META[slot].suggestedModel,
      };
    }
    return map;
  };

  const [slotDrafts, setSlotDrafts] = useState(() =>
    buildInitialSlotDrafts(modelStatus),
  );

  // Feedback / async state
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{
    channel: SetupChannelTab;
    res: TestProviderResponse;
  } | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);

  useEffect(() => {
    if (modelStatus?.codexCli) {
      setCodexStatus(modelStatus.codexCli);
    }
    setSlotDrafts(buildInitialSlotDrafts(modelStatus));
  }, [modelStatus]);

  const compliance = modelStatus?.complianceNotice ?? DEFAULT_COMPLIANCE_NOTICE;
  const providers = modelStatus?.providers ?? [];

  const runUpsert = async (req: UpsertProviderRequest, tag: string) => {
    setBusyAction(tag);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      const fn = onUpsertProvider ?? ((r: UpsertProviderRequest) => upsertModelProvider(r));
      const nextStatus = await fn(req);
      onStatusUpdated?.(nextStatus);
      setFeedbackSuccess(`Saved "${req.label}" and updated task slot bindings.`);
    } catch (err) {
      setFeedbackError(
        err instanceof Error ? err.message : 'Failed to save model provider.',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const runTest = async (
    channel: SetupChannelTab,
    req: TestProviderRequest,
    tag: string,
  ) => {
    setBusyAction(tag);
    setFeedbackError(null);
    setTestResult(null);
    try {
      const fn = onTestProvider ?? ((r: TestProviderRequest) => testModelProvider(r));
      const res = await fn(req);
      setTestResult({ channel, res });
    } catch (err) {
      setTestResult({
        channel,
        res: {
          ok: false,
          latencyMs: 0,
          message:
            err instanceof Error ? err.message : 'Connectivity check failed.',
        },
      });
    } finally {
      setBusyAction(null);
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
        err instanceof Error ? err.message : 'Unable to probe local Codex CLI status.',
      );
    } finally {
      setCheckingCodex(false);
    }
  };

  const handleSaveSlotBindings = async () => {
    setBusyAction('save-bindings');
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      const bindings = ALL_TASK_MODEL_SLOTS.map((slot) => {
        const draft = slotDrafts[slot];
        return {
          slot,
          providerId: draft.providerId ? draft.providerId : null,
          modelId: draft.providerId && draft.modelId.trim() ? draft.modelId.trim() : null,
        };
      });
      const fn =
        onUpdateBindings ?? ((r: UpdateBindingsRequest) => updateModelBindings(r));
      const nextStatus = await fn({ bindings });
      onStatusUpdated?.(nextStatus);
      setFeedbackSuccess('Updated 4-slot model routing bindings.');
    } catch (err) {
      setFeedbackError(
        err instanceof Error ? err.message : 'Failed to update slot bindings.',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveGoogle = (e: React.FormEvent) => {
    e.preventDefault();
    if (googleMode === 'gemini_api') {
      void runUpsert(
        {
          kind: 'gemini_api',
          label: 'Google AI Studio (Gemini API)',
          apiKey: geminiApiKey.trim() || undefined,
          defaultModel: geminiChatModel.trim() || 'gemini-2.5-flash',
          enabled: true,
          bindSlots: {
            multimodal_ingest: geminiChatModel.trim() || 'gemini-2.5-flash',
            fast_extract: geminiChatModel.trim() || 'gemini-2.5-flash',
            deep_reasoning: geminiDeepModel.trim() || 'gemini-2.5-pro',
            embedding: geminiEmbedModel.trim() || 'gemini-embedding-001',
          },
        },
        'save-google',
      );
    } else {
      void runUpsert(
        {
          kind: 'vertex_adc',
          label: 'Google Cloud Vertex AI (ADC)',
          defaultModel: geminiChatModel.trim() || 'gemini-2.5-flash',
          extraConfig: {
            project: vertexProject.trim() || undefined,
            location: vertexLocation.trim() || 'us-central1',
            credentialsJson: vertexCredentialsJson.trim() || undefined,
          },
          enabled: true,
          bindSlots: {
            multimodal_ingest: geminiChatModel.trim() || 'gemini-2.5-flash',
            fast_extract: geminiChatModel.trim() || 'gemini-2.5-flash',
            deep_reasoning: geminiDeepModel.trim() || 'gemini-2.5-pro',
            embedding: geminiEmbedModel.trim() || 'gemini-embedding-001',
          },
        },
        'save-vertex',
      );
    }
  };

  const handleSaveCodex = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanModel = codexModel.trim() || 'gpt-5-codex';
    const bindSlots: Partial<Record<TaskModelSlot, string>> = {};
    if (codexBindFast) bindSlots.fast_extract = cleanModel;
    if (codexBindDeep) bindSlots.deep_reasoning = cleanModel;
    void runUpsert(
      {
        kind: 'codex_cli',
        label: 'Local OpenAI Codex CLI',
        defaultModel: cleanModel,
        enabled: true,
        bindSlots,
      },
      'save-codex',
    );
  };

  const handleSaveOpenAi = (e: React.FormEvent) => {
    e.preventDefault();
    const chatModel = oaiModel.trim() || 'gpt-4o';
    const embedModel = oaiEmbedModel.trim() || 'text-embedding-3-small';
    const bindSlots: Partial<Record<TaskModelSlot, string>> = {};
    if (oaiSlots.multimodal_ingest) bindSlots.multimodal_ingest = chatModel;
    if (oaiSlots.fast_extract) bindSlots.fast_extract = chatModel;
    if (oaiSlots.deep_reasoning) bindSlots.deep_reasoning = chatModel;
    if (oaiSlots.embedding) bindSlots.embedding = embedModel;
    void runUpsert(
      {
        kind: 'openai_compatible',
        label: oaiLabel.trim() || 'OpenAI-Compatible API',
        baseUrl: oaiBaseUrl.trim() || 'https://api.openai.com/v1',
        apiKey: oaiApiKey.trim() || undefined,
        defaultModel: chatModel,
        enabled: true,
        bindSlots,
      },
      'save-oai',
    );
  };

  return (
    <div
      data-testid="sidekick-model-setup-card"
      className="lg-card rounded-2xl p-3.5 sm:p-4 space-y-3.5 border border-[var(--border)] text-[var(--ink)]"
    >
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="inline-flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" aria-hidden="true" />
            <span className="lg-eyebrow">Model Routing · 4 Task Slots</span>
          </span>
          <span
            className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
              modelStatus?.allSlotsConfigured
                ? 'bg-[#34C759]/14 text-[#15803D] dark:text-[#30D158]'
                : modelStatus?.configured
                  ? 'bg-[#007AFF]/12 text-[var(--accent)]'
                  : 'bg-[#FF9500]/15 text-[#B45309] dark:text-[#FBBF24]'
            }`}
          >
            {modelStatus?.allSlotsConfigured
              ? 'All 4 slots active'
              : modelStatus?.configured
                ? 'Core reasoning active'
                : 'Setup required'}
          </span>

          {requiredSlot && (
            <span
              data-testid="required-slot-pill"
              className="px-2 py-0.5 rounded-full bg-[#FF9500]/16 text-[#B45309] dark:text-[#FBBF24] text-[11px] font-semibold inline-flex items-center gap-1"
            >
              <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />
              <span>Slot required: {requiredSlot}</span>
            </span>
          )}
        </div>

        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close model setup card"
            className="lg-btn min-h-[26px] px-2.5 rounded-full text-[11px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer"
          >
            <span>Close</span>
            <X className="w-3 h-3" aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Section A: 4 Capability Slots Matrix */}
      <div className="space-y-2">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {ALL_TASK_MODEL_SLOTS.map((slot) => {
            const meta = SLOT_META[slot];
            const binding = modelStatus?.slots?.[slot];
            const isConfigured = Boolean(binding?.configured);
            const isHighlighted = requiredSlot === slot;
            const draft = slotDrafts[slot];

            return (
              <div
                key={slot}
                data-testid={`model-slot-${slot}`}
                className={`rounded-xl border p-2.5 space-y-1.5 bg-[var(--surface-solid)]/80 ${
                  isHighlighted
                    ? 'border-[#FF9500] ring-1 ring-[#FF9500]/35'
                    : 'border-[var(--border)]'
                }`}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="inline-flex items-center gap-1.5 min-w-0">
                    <span
                      aria-hidden="true"
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        isConfigured ? 'bg-[#34C759]' : 'bg-[#FF9500]'
                      }`}
                    />
                    <span className="text-[12px] font-semibold text-[var(--ink)] truncate">
                      {meta.title} · {meta.zhTitle}
                    </span>
                  </span>
                  <span className="font-mono text-[10.5px] text-[var(--ink-muted)] shrink-0">
                    {slot}
                  </span>
                </div>

                <p className="text-[11px] text-[var(--ink-muted)] leading-snug">
                  {binding?.configured && binding.providerLabel
                    ? `${binding.providerLabel} · ${binding.modelId ?? ''}`
                    : meta.description}
                </p>

                {providers.length > 0 && (
                  <div className="grid grid-cols-2 gap-1.5 pt-0.5">
                    <select
                      id={`fn-slot-provider-${slot}`}
                      aria-label={`Provider for ${slot}`}
                      value={draft.providerId}
                      onChange={(e) =>
                        setSlotDrafts((prev) => ({
                          ...prev,
                          [slot]: { ...prev[slot], providerId: e.target.value },
                        }))
                      }
                      className="h-7 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 text-[11px] text-[var(--ink)] min-w-0"
                    >
                      <option value="">Unbound</option>
                      {providers.map((p) => {
                        const eligible = isProviderEligibleForSlot(p, slot);
                        return (
                          <option key={p.id} value={p.id} disabled={!eligible}>
                            {eligible
                              ? p.label
                              : `${p.label} (Disabled · text-only)`}
                          </option>
                        );
                      })}
                    </select>
                    <input
                      id={`fn-slot-model-${slot}`}
                      type="text"
                      aria-label={`Model ID for ${slot}`}
                      value={draft.modelId}
                      placeholder={meta.suggestedModel}
                      onChange={(e) =>
                        setSlotDrafts((prev) => ({
                          ...prev,
                          [slot]: { ...prev[slot], modelId: e.target.value },
                        }))
                      }
                      className="h-7 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 font-mono text-[11px] text-[var(--ink)] min-w-0"
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {providers.length > 0 && (
          <div className="flex justify-end">
            <button
              type="button"
              data-testid="save-slot-bindings-btn"
              disabled={busyAction !== null}
              onClick={handleSaveSlotBindings}
              className="lg-btn min-h-[28px] px-3 rounded-full text-[11.5px] font-semibold text-[var(--accent)] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
            >
              {busyAction === 'save-bindings' ? (
                <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
              ) : (
                <Check className="w-3 h-3" aria-hidden="true" />
              )}
              <span>Save Slot Bindings</span>
            </button>
          </div>
        )}
      </div>

      {/* Section B: 3 Provider Channel Tabs (all 3 mounted; inactive tabs use `hidden` for SSR + Playwright parity) */}
      <div className="space-y-3 pt-2 border-t border-[var(--border)]">
        <div
          role="tablist"
          aria-label="Model provider channels"
          className="inline-flex flex-wrap items-center gap-0.5 p-1 rounded-full lg-track"
        >
          {(
            [
              { id: 'google', label: '① Google Official' },
              { id: 'codex_cli', label: '② OpenAI Codex CLI' },
              { id: 'openai_compatible', label: '③ OpenAI-Compatible API' },
            ] as const
          ).map((tab) => {
            const active = activeChannel === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`setup-channel-tab-${tab.id}`}
                onClick={() => {
                  setActiveChannel(tab.id);
                  setFeedbackError(null);
                  setFeedbackSuccess(null);
                }}
                className={`min-h-[28px] px-3 rounded-full text-[11.5px] transition-all cursor-pointer ${
                  active
                    ? 'lg-pill-active font-semibold'
                    : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Channel 1: Google Official (gemini_api + vertex_adc + Clause 6 `agy` OAuth Warning) */}
        <form
          onSubmit={handleSaveGoogle}
          data-testid="channel-panel-google"
          aria-hidden={activeChannel !== 'google'}
          className={activeChannel === 'google' ? 'space-y-3' : 'hidden'}
        >
          <div
            role="note"
            data-testid="google-agy-compliance-warning"
            className="rounded-xl border border-[#F59E0B]/40 bg-[#F59E0B]/10 p-3 space-y-1.5 text-[11.5px]"
          >
            <div className="flex items-center gap-1.5 font-semibold text-[#B45309] dark:text-[#FBBF24]">
              <ShieldAlert className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>{compliance.headline}</span>
            </div>
            <p className="text-[var(--ink)] leading-relaxed">
              {compliance.prohibitedChannelWarning}
            </p>
            {(!/clause\s*6/i.test(compliance.prohibitedChannelWarning) ||
              !/\bagy\b/i.test(compliance.prohibitedChannelWarning)) && (
              <p className="text-[var(--ink-secondary)] leading-relaxed">
                Personal consumer Google One AI Pro / AI Ultra migrated to closed{' '}
                <code>agy</code> OAuth; third-party wrapping violates Clause 6
                (account suspension risk / 防封号提示).
              </p>
            )}
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[11px] text-[var(--ink-secondary)]">
              <span className="font-semibold">Compliant paths:</span>
              {compliance.recommendedChannels.map((item) => (
                <span
                  key={item}
                  className="px-2 py-0.5 rounded-full bg-[var(--surface-solid)] border border-[var(--border)]"
                >
                  {item}
                </span>
              ))}
            </div>
          </div>

          <div className="inline-flex items-center gap-1 p-0.5 rounded-full lg-track text-[11.5px]">
            <button
              type="button"
              onClick={() => setGoogleMode('gemini_api')}
              className={`px-2.5 py-1 rounded-full cursor-pointer ${
                googleMode === 'gemini_api'
                  ? 'lg-pill-active font-semibold'
                  : 'text-[var(--ink-muted)]'
              }`}
            >
              AI Studio API Key
            </button>
            <button
              type="button"
              onClick={() => setGoogleMode('vertex_adc')}
              className={`px-2.5 py-1 rounded-full cursor-pointer ${
                googleMode === 'vertex_adc'
                  ? 'lg-pill-active font-semibold'
                  : 'text-[var(--ink-muted)]'
              }`}
            >
              Vertex AI ADC / Cloud Credits
            </button>
          </div>

          {googleMode === 'gemini_api' ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div className="sm:col-span-2">
                <label
                  htmlFor="fn-google-api-key"
                  className="block text-[11px] font-medium text-[var(--ink-muted)] mb-1"
                >
                  Google AI Studio API Key{' '}
                  {modelStatus?.envDetected?.geminiApiKey
                    ? '(GEMINI_API_KEY detected in env)'
                    : ''}
                </label>
                <input
                  id="fn-google-api-key"
                  type="password"
                  value={geminiApiKey}
                  onChange={(e) => setGeminiApiKey(e.target.value)}
                  placeholder="AIzaSy... (or leave blank to use host GEMINI_API_KEY)"
                  className="w-full h-8 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 text-[12px] text-[var(--ink)]"
                />
              </div>
              <div>
                <label
                  htmlFor="fn-google-chat-model"
                  className="block text-[11px] font-medium text-[var(--ink-muted)] mb-1"
                >
                  Multimodal & Fast Model
                </label>
                <input
                  id="fn-google-chat-model"
                  type="text"
                  value={geminiChatModel}
                  onChange={(e) => setGeminiChatModel(e.target.value)}
                  className="w-full h-8 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 font-mono text-[11.5px] text-[var(--ink)]"
                />
              </div>
              <div>
                <label
                  htmlFor="fn-google-deep-model"
                  className="block text-[11px] font-medium text-[var(--ink-muted)] mb-1"
                >
                  Deep Reasoning & Embedding
                </label>
                <div className="grid grid-cols-2 gap-1.5">
                  <input
                    id="fn-google-deep-model"
                    type="text"
                    value={geminiDeepModel}
                    onChange={(e) => setGeminiDeepModel(e.target.value)}
                    aria-label="Gemini deep reasoning model"
                    className="h-8 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-2 font-mono text-[11px] text-[var(--ink)] min-w-0"
                  />
                  <input
                    id="fn-google-embed-model"
                    type="text"
                    value={geminiEmbedModel}
                    onChange={(e) => setGeminiEmbedModel(e.target.value)}
                    aria-label="Gemini embedding model"
                    className="h-8 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-2 font-mono text-[11px] text-[var(--ink)] min-w-0"
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label
                  htmlFor="fn-vertex-project"
                  className="block text-[11px] font-medium text-[var(--ink-muted)] mb-1"
                >
                  GCP Project ID{' '}
                  {modelStatus?.envDetected?.vertexAdc ? '(ADC detected)' : ''}
                </label>
                <input
                  id="fn-vertex-project"
                  type="text"
                  value={vertexProject}
                  onChange={(e) => setVertexProject(e.target.value)}
                  placeholder="my-research-gcp-project"
                  className="w-full h-8 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 text-[12px] text-[var(--ink)]"
                />
              </div>
              <div>
                <label
                  htmlFor="fn-vertex-location"
                  className="block text-[11px] font-medium text-[var(--ink-muted)] mb-1"
                >
                  Vertex Location
                </label>
                <input
                  id="fn-vertex-location"
                  type="text"
                  value={vertexLocation}
                  onChange={(e) => setVertexLocation(e.target.value)}
                  placeholder="us-central1"
                  className="w-full h-8 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 font-mono text-[12px] text-[var(--ink)]"
                />
              </div>
              <div className="sm:col-span-2">
                <label
                  htmlFor="fn-vertex-sa"
                  className="block text-[11px] font-medium text-[var(--ink-muted)] mb-1"
                >
                  Optional Service Account JSON (leave empty to use `gcloud auth application-default login`)
                </label>
                <textarea
                  id="fn-vertex-sa"
                  rows={2}
                  value={vertexCredentialsJson}
                  onChange={(e) => setVertexCredentialsJson(e.target.value)}
                  placeholder='{"type":"service_account", ...}'
                  className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] p-2 font-mono text-[11px] text-[var(--ink)] resize-none"
                />
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              data-testid="test-google-provider-btn"
              disabled={busyAction !== null}
              onClick={() =>
                void runTest(
                  'google',
                  googleMode === 'gemini_api'
                    ? {
                        kind: 'gemini_api',
                        apiKey: geminiApiKey.trim() || undefined,
                        modelId: geminiChatModel.trim() || 'gemini-2.5-flash',
                      }
                    : {
                        kind: 'vertex_adc',
                        modelId: geminiChatModel.trim() || 'gemini-2.5-flash',
                        extraConfig: {
                          project: vertexProject.trim() || undefined,
                          location: vertexLocation.trim() || 'us-central1',
                          credentialsJson:
                            vertexCredentialsJson.trim() || undefined,
                        },
                      },
                  'test-google',
                )
              }
              className="lg-btn min-h-[30px] px-3 rounded-full text-[11.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
            >
              {busyAction === 'test-google' && (
                <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
              )}
              <span>Test Gemini Connection</span>
            </button>

            <button
              type="submit"
              data-testid="save-google-provider-btn"
              disabled={busyAction !== null}
              className="min-h-[30px] px-4 rounded-full bg-[var(--accent)] hover:opacity-90 disabled:opacity-45 text-white text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
            >
              {busyAction === 'save-google' || busyAction === 'save-vertex' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Check className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>Save & Bind All 4 Slots</span>
            </button>
          </div>

          {testResult?.channel === 'google' && (
            <div
              role="status"
              className={`rounded-xl px-3 py-2 text-[11.5px] flex items-center justify-between gap-2 ${
                testResult.res.ok
                  ? 'bg-[#34C759]/12 text-[#15803D] dark:text-[#30D158]'
                  : 'bg-[#FF3B30]/12 text-[#FF3B30] dark:text-[#FF453A]'
              }`}
            >
              <span>{testResult.res.message}</span>
              {testResult.res.latencyMs > 0 && (
                <span className="font-mono shrink-0">
                  {testResult.res.latencyMs}ms
                </span>
              )}
            </div>
          )}
        </form>

        {/* Channel 2: Local Official OpenAI Codex CLI (Text-Only Slot Guardrails) */}
        <form
          onSubmit={handleSaveCodex}
          data-testid="channel-panel-codex"
          aria-hidden={activeChannel !== 'codex_cli'}
          className={activeChannel === 'codex_cli' ? 'space-y-3' : 'hidden'}
        >
          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Terminal className="w-4 h-4 text-[var(--accent)] shrink-0" aria-hidden="true" />
                <span className="text-[12px] font-semibold text-[var(--ink)]">
                  Local Official Codex CLI Session (`codex login`)
                </span>
                <span
                  className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${
                    codexStatus.loggedIn
                      ? 'bg-[#34C759]/14 text-[#15803D] dark:text-[#30D158]'
                      : 'bg-[var(--subtle)] text-[var(--ink-muted)]'
                  }`}
                >
                  {codexStatus.loggedIn
                    ? `Logged in (${codexStatus.authMode})`
                    : codexStatus.installed
                      ? 'Not logged in'
                      : 'CLI not detected'}
                </span>
              </div>

              <button
                type="button"
                data-testid="check-codex-status-btn"
                disabled={checkingCodex}
                onClick={() => void handleCheckCodex()}
                className="lg-btn min-h-[28px] px-3 rounded-full text-[11.5px] font-medium text-[var(--accent)] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
              >
                <RefreshCw
                  className={`w-3 h-3 ${checkingCodex ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>Check Codex Status · 检测本机 Codex 登录</span>
              </button>
            </div>

            <p className="text-[11.5px] text-[var(--ink-secondary)]">
              {codexStatus.statusText}
            </p>
            {codexStatus.loginHint && (
              <p className="text-[11px] font-mono text-[var(--ink-muted)]">
                {codexStatus.loginHint}
              </p>
            )}
          </div>

          <div className="space-y-1.5 text-[11.5px]">
            <span className="block font-semibold text-[var(--ink)]">
              Slot Eligibility Guardrails (`codex_cli`):
            </span>

            <label
              htmlFor="fn-codex-slot-fast"
              className="flex items-start gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)]/80 px-3 py-2 cursor-pointer"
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
                  fast_extract
                </strong>{' '}
                — Eligible for structured text scoping, base KG extraction &amp; graph governance.
              </span>
            </label>

            <label
              htmlFor="fn-codex-slot-deep"
              className="flex items-start gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)]/80 px-3 py-2 cursor-pointer"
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
                  deep_reasoning
                </strong>{' '}
                — Eligible for Stage 02 3-lens induction, epistemic tensions &amp; grounded synthesis.
              </span>
            </label>

            <label
              htmlFor="fn-codex-slot-multimodal"
              data-testid="codex-disabled-multimodal_ingest"
              className="flex items-start gap-2 rounded-xl border border-[var(--border)] bg-[var(--subtle)]/55 px-3 py-2 opacity-75 cursor-not-allowed"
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
              <span className="text-[var(--ink-muted)]">
                <strong className="font-semibold text-[var(--ink)]">
                  multimodal_ingest — Disabled
                </strong>{' '}
                (Codex CLI supports text reasoning only; bind Gemini or OpenAI-compatible vision/audio for Stage 01 slicing · 仅支持文本推理，不支持多模态切片)
              </span>
            </label>

            <label
              htmlFor="fn-codex-slot-embedding"
              data-testid="codex-disabled-embedding"
              className="flex items-start gap-2 rounded-xl border border-[var(--border)] bg-[var(--subtle)]/55 px-3 py-2 opacity-75 cursor-not-allowed"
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
              <span className="text-[var(--ink-muted)]">
                <strong className="font-semibold text-[var(--ink)]">
                  embedding — Disabled
                </strong>{' '}
                (Codex CLI does not expose vector embedding endpoints · 不提供 768d 向量嵌入接口)
              </span>
            </label>
          </div>

          <div className="flex flex-wrap items-end justify-between gap-2.5">
            <div className="flex-1 min-w-[180px]">
              <label
                htmlFor="fn-codex-model"
                className="block text-[11px] font-medium text-[var(--ink-muted)] mb-1"
              >
                Codex Model ID
              </label>
              <input
                id="fn-codex-model"
                type="text"
                value={codexModel}
                onChange={(e) => setCodexModel(e.target.value)}
                placeholder="gpt-5-codex"
                className="w-full h-8 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 font-mono text-[12px] text-[var(--ink)]"
              />
            </div>

            <button
              type="submit"
              data-testid="save-codex-provider-btn"
              disabled={busyAction !== null || (!codexBindFast && !codexBindDeep)}
              className="min-h-[32px] px-4 rounded-full bg-[var(--accent)] hover:opacity-90 disabled:opacity-45 text-white text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
            >
              {busyAction === 'save-codex' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Check className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>Bind Codex CLI to Text Slots</span>
            </button>
          </div>
        </form>

        {/* Channel 3: Universal OpenAI-Compatible API (`baseURL` + `apiKey` + `model` + Tester) */}
        <form
          onSubmit={handleSaveOpenAi}
          data-testid="channel-panel-openai"
          aria-hidden={activeChannel !== 'openai_compatible'}
          className={activeChannel === 'openai_compatible' ? 'space-y-3' : 'hidden'}
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <label
                htmlFor="fn-oai-label"
                className="block text-[11px] font-medium text-[var(--ink-muted)] mb-1"
              >
                Provider Label
              </label>
              <input
                id="fn-oai-label"
                type="text"
                value={oaiLabel}
                onChange={(e) => setOaiLabel(e.target.value)}
                placeholder="OpenAI / OpenRouter / DeepSeek / Local"
                className="w-full h-8 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 text-[12px] text-[var(--ink)]"
              />
            </div>

            <div>
              <label
                htmlFor="fn-oai-base-url"
                className="block text-[11px] font-medium text-[var(--ink-muted)] mb-1"
              >
                OpenAI-Compatible baseURL
              </label>
              <input
                id="fn-oai-base-url"
                data-testid="openai-base-url-input"
                type="url"
                value={oaiBaseUrl}
                onChange={(e) => setOaiBaseUrl(e.target.value)}
                placeholder="https://api.openai.com/v1"
                className="w-full h-8 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 font-mono text-[11.5px] text-[var(--ink)]"
              />
            </div>

            <div>
              <label
                htmlFor="fn-oai-api-key"
                className="block text-[11px] font-medium text-[var(--ink-muted)] mb-1"
              >
                API Key{' '}
                {modelStatus?.envDetected?.openaiApiKey
                  ? '(OPENAI_API_KEY detected)'
                  : ''}
              </label>
              <input
                id="fn-oai-api-key"
                data-testid="openai-api-key-input"
                type="password"
                value={oaiApiKey}
                onChange={(e) => setOaiApiKey(e.target.value)}
                placeholder="sk-..."
                className="w-full h-8 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 text-[12px] text-[var(--ink)]"
              />
            </div>

            <div className="grid grid-cols-2 gap-1.5">
              <div>
                <label
                  htmlFor="fn-oai-model"
                  className="block text-[11px] font-medium text-[var(--ink-muted)] mb-1"
                >
                  Chat Model
                </label>
                <input
                  id="fn-oai-model"
                  data-testid="openai-model-input"
                  type="text"
                  value={oaiModel}
                  onChange={(e) => setOaiModel(e.target.value)}
                  placeholder="gpt-4o"
                  className="w-full h-8 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-2 font-mono text-[11.5px] text-[var(--ink)]"
                />
              </div>

              <div>
                <label
                  htmlFor="fn-oai-embed-model"
                  className="block text-[11px] font-medium text-[var(--ink-muted)] mb-1"
                >
                  Embedding Model
                </label>
                <input
                  id="fn-oai-embed-model"
                  type="text"
                  value={oaiEmbedModel}
                  onChange={(e) => setOaiEmbedModel(e.target.value)}
                  placeholder="text-embedding-3-small"
                  className="w-full h-8 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-2 font-mono text-[11px] text-[var(--ink)]"
                />
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <span className="font-medium text-[var(--ink-muted)]">Bind slots:</span>
            {ALL_TASK_MODEL_SLOTS.map((slot) => (
              <label
                key={slot}
                htmlFor={`fn-oai-bind-${slot}`}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-[var(--border)] bg-[var(--surface-solid)] cursor-pointer"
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
                <span className="font-mono">{slot}</span>
              </label>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              data-testid="test-openai-provider-btn"
              disabled={busyAction !== null}
              onClick={() =>
                void runTest(
                  'openai_compatible',
                  {
                    kind: 'openai_compatible',
                    baseUrl: oaiBaseUrl.trim() || 'https://api.openai.com/v1',
                    apiKey: oaiApiKey.trim() || undefined,
                    modelId: oaiModel.trim() || 'gpt-4o',
                  },
                  'test-oai',
                )
              }
              className="lg-btn min-h-[30px] px-3 rounded-full text-[11.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
            >
              {busyAction === 'test-oai' && (
                <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
              )}
              <span>Test Connection · 测试连通性</span>
            </button>

            <button
              type="submit"
              data-testid="save-openai-provider-btn"
              disabled={busyAction !== null}
              className="min-h-[30px] px-4 rounded-full bg-[var(--accent)] hover:opacity-90 disabled:opacity-45 text-white text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
            >
              {busyAction === 'save-oai' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Check className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>Save &amp; Bind Provider</span>
            </button>
          </div>

          {testResult?.channel === 'openai_compatible' && (
            <div
              role="status"
              data-testid="openai-test-result"
              className={`rounded-xl px-3 py-2 text-[11.5px] space-y-1.5 ${
                testResult.res.ok
                  ? 'bg-[#34C759]/12 text-[#15803D] dark:text-[#30D158]'
                  : 'bg-[#FF3B30]/12 text-[#FF3B30] dark:text-[#FF453A]'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span>
                  {testResult.res.ok
                    ? `Connected · ${testResult.res.latencyMs}ms — ${testResult.res.message}`
                    : testResult.res.message}
                </span>
              </div>
              {testResult.res.detectedModels &&
                testResult.res.detectedModels.length > 0 && (
                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {testResult.res.detectedModels.slice(0, 6).map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setOaiModel(m)}
                        className="px-2 py-0.5 rounded-full bg-[var(--surface-solid)] border border-[var(--border)] text-[10.5px] font-mono text-[var(--ink)] cursor-pointer"
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                )}
            </div>
          )}
        </form>
      </div>

      {/* Feedback Banner */}
      {feedbackError && (
        <p
          role="alert"
          className="rounded-xl bg-[#FF3B30]/10 px-3 py-2 text-[11.5px] text-[#FF3B30] dark:text-[#FF453A]"
        >
          {feedbackError}
        </p>
      )}
      {feedbackSuccess && (
        <div
          role="status"
          className="rounded-xl bg-[#34C759]/12 px-3 py-2 text-[11.5px] text-[#15803D] dark:text-[#30D158] flex items-center gap-1.5"
        >
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{feedbackSuccess}</span>
        </div>
      )}
    </div>
  );
}

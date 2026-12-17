import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import App from '../../App';
import type {
  ModelOnboardingStatus,
  ParserServiceStatus,
  ProjectSummary,
} from '../../domain/apiTypes';
import {
  CASE_04_PROJECT_ID,
  INITIAL_SLICES,
  INITIAL_SOURCES,
  type DataSlice,
} from '../../domain/data';
import { LocaleProvider } from '../../domain/i18n';
import { ThemeProvider } from '../../domain/theme';
import { createInitialStudioState, deriveKnowledgeGraph } from '../../domain/workspace';
import { AddSourceModal } from '../AddSourceModal';
import { AgentRail } from '../AgentRail';
import { ProjectHub } from '../ProjectHub';
import { SourcesStage } from '../SourcesStage';
import { TopBarControls } from '../TopBarControls';
import { TopNav } from '../TopNav';

const noop = () => {};

function renderWithProviders(
  el: React.ReactElement,
  locale: 'zh' | 'en' = 'zh',
): string {
  return renderToStaticMarkup(
    React.createElement(ThemeProvider, {
      initialMode: 'light',
      initialSystemDark: false,
      children: React.createElement(LocaleProvider, {
        locale,
        setLocale: noop,
        children: el,
      }),
    }),
  );
}

function makeSampleSummary(): ProjectSummary {
  return {
    id: CASE_04_PROJECT_ID,
    title: '东巷夜间出行与照明审计',
    description: '示例项目',
    caseDossierTitle: '东巷夜间出行与照明审计',
    isCase04Seed: true,
    isActive: true,
    activeStage: 'sources',
    sourceCount: 5,
    sliceCount: 11,
    nodeCount: 7,
    edgeCount: 6,
    createdAt: '2026-12-10T00:00:00Z',
    updatedAt: '2026-12-11T00:00:00Z',
  };
}

function makeMixedEngineStatus(): ModelOnboardingStatus {
  return {
    configured: true,
    allSlotsConfigured: false,
    activeCliHarnessId: 'pi',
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
    embeddingStatus: {
      mode: 'builtin_keyword_hash',
      providerId: null,
      providerLabel: 'Builtin Keyword Similarity',
      modelId: 'deterministic-hash-768',
      spaceId: 'local:deterministic-768',
      dimensions: 768,
      fallbackReason: null,
    },
  };
}

const BASE_CAPABILITIES: ParserServiceStatus['capabilities'] = {
  layout: true,
  tableMarkdown: true,
  formulaLatex: true,
  figureCrop: true,
  page1CoverFilter: true,
};

describe('Wave 2 — Cross-Workbench Status Sync, Planned Route & Parser Provenance', () => {
  it('syncs TopBarControls, TopNav, ProjectHub, and AgentRail without contradiction when fast_extract and deep_reasoning differ', () => {
    const status = makeMixedEngineStatus();
    const studioState = createInitialStudioState();
    const graph = deriveKnowledgeGraph(studioState, true);
    const summary = makeSampleSummary();

    for (const locale of ['zh', 'en'] as const) {
      const controlsHtml = renderWithProviders(
        React.createElement(TopBarControls, {
          locale,
          onToggleLocale: noop,
          modelConfigured: true,
          modelStatus: status,
          onOpenModelSetup: noop,
          langTestId: 'hub-language-toggle-btn',
          settingsTestId: 'hub-settings-btn',
          settingsDotTestId: 'hub-settings-status-dot',
        }),
        locale,
      );
      const navHtml = renderWithProviders(
        React.createElement(TopNav, {
          stage: 'sources',
          projects: [summary],
          activeProjectId: summary.id,
          modelConfigured: true,
          modelStatus: status,
          onSelectStage: noop,
          onOpenAddSource: noop,
        }),
        locale,
      );
      const hubHtml = renderWithProviders(
        React.createElement(ProjectHub, {
          projects: [summary],
          activeProjectId: summary.id,
          modelConfigured: true,
          modelStatus: status,
          onOpenProject: noop,
          onCreateProject: noop,
          onRequestDeleteProject: noop,
          onExportProject: noop,
          onLoadSampleCase04: noop,
          onOpenModelSetup: noop,
          onReturnToCover: noop,
        }),
        locale,
      );
      const railHtml = renderWithProviders(
        React.createElement(AgentRail, {
          projectId: summary.id,
          stage: 'sources',
          contextLabel: '01',
          messages: studioState.agentMessages,
          graph,
          open: true,
          workingState: {
            prompt: 'Analyze',
            steps: ['Inspecting excerpts'],
            activeStepIdx: 0,
          },
          recentPageUpdate: null,
          modelStatus: status,
          onToggleOpen: noop,
          onSendMessage: noop,
          onTriggerAction: noop,
          onTraceGraphItem: noop,
          onTriggerGapAction: noop,
        }),
        locale,
      );

      for (const barHtml of [controlsHtml, navHtml, hubHtml]) {
        assert.match(barHtml, /DeepSeek/);
        assert.doesNotMatch(barHtml, /Local Deploy|本地部署/);
        assert.match(barHtml, /data-testid="theme-switcher"/);
      }
      assert.match(railHtml, /data-testid="sidekick-active-model-badge"[^>]*>DeepSeek · deepseek-reasoner</);
      assert.match(railHtml, /· DeepSeek</);
      assert.doesNotMatch(railHtml, /Local Deploy|本地部署/);
      assert.match(
        railHtml,
        locale === 'zh'
          ? /data-testid="sidekick-embedding-status"[^>]*>[^<]*离线关键词相似度/
          : /data-testid="sidekick-embedding-status"[^>]*>[^<]*Offline Keyword Similarity/,
      );
    }
  });

  it('never renders a green AI readiness dot in ProjectHub or TopNav when offline=true', () => {
    const readyStatus = makeMixedEngineStatus();
    const summary = makeSampleSummary();

    for (const locale of ['zh', 'en'] as const) {
      const hubOfflineHtml = renderWithProviders(
        React.createElement(ProjectHub, {
          offline: true,
          projects: [summary],
          activeProjectId: summary.id,
          modelConfigured: true,
          modelStatus: readyStatus,
          onOpenProject: noop,
          onCreateProject: noop,
          onRequestDeleteProject: noop,
          onExportProject: noop,
          onLoadSampleCase04: noop,
          onOpenModelSetup: noop,
          onReturnToCover: noop,
        }),
        locale,
      );

      assert.match(hubOfflineHtml, /data-testid="hub-settings-status-dot"[^>]*class="fn-hub-dot-idle"/);
      assert.match(hubOfflineHtml, /style="background-color:#9AA1AE"/);
      assert.doesNotMatch(hubOfflineHtml, /fn-hub-dot-ready|#16A34A/);
      assert.match(
        hubOfflineHtml,
        locale === 'en' ? /title="AI Settings · Offline"/ : /title="AI 设置 · 离线模式"/,
      );

      const navOfflineHtml = renderWithProviders(
        React.createElement(TopNav, {
          offline: true,
          stage: 'sources',
          projects: [summary],
          activeProjectId: summary.id,
          modelConfigured: true,
          modelStatus: readyStatus,
          onSelectStage: noop,
          onOpenAddSource: noop,
        }),
        locale,
      );
      assert.match(navOfflineHtml, /data-testid="topnav-settings-status-dot"[^>]*class="fn-hub-dot-idle"/);
      assert.doesNotMatch(navOfflineHtml, /fn-hub-dot-ready|#16A34A/);
    }
  });

  it('renders truthful plannedRoute upload badge in AddSourceModal (B29)', () => {
    const offlineParser: ParserServiceStatus = {
      mode: 'pp_structure_v3_docker',
      endpoint: 'http://127.0.0.1:8080',
      healthy: true,
      reachable: true,
      capabilities: BASE_CAPABILITIES,
      statusText: 'Docker ready',
      plannedRoute: {
        mode: 'pp_structure_v3_docker',
        isGuaranteedOffline: true,
        label: 'PP-StructureV3 Docker',
        mayUseRemoteModel: false,
        reason: null,
      },
    };

    const offlineHtml = renderWithProviders(
      React.createElement(AddSourceModal, {
        open: true,
        existingSources: INITIAL_SOURCES,
        parserStatus: offlineParser,
        onClose: noop,
        onAddPreset: noop,
        onAddCustom: () => null,
      }),
      'en',
    );
    assert.match(offlineHtml, /data-testid="local-parser-zero-key-badge"[^>]*data-guaranteed-offline="true"/);
    assert.match(offlineHtml, /Local offline parsing · PP-StructureV3 Docker/);

    const remoteVisionParser: ParserServiceStatus = {
      mode: 'pp_structure_v3_remote',
      endpoint: 'https://parser.example.com',
      healthy: true,
      reachable: true,
      capabilities: BASE_CAPABILITIES,
      statusText: 'Remote GPU',
      plannedRoute: {
        mode: 'pp_structure_v3_remote',
        isGuaranteedOffline: false,
        label: 'Gemini Multimodal + Remote Layout',
        mayUseRemoteModel: true,
        reason: 'Configured multimodal model handles PDF vision fallback',
      },
    };

    for (const locale of ['en', 'zh'] as const) {
      const remoteHtml = renderWithProviders(
        React.createElement(AddSourceModal, {
          open: true,
          existingSources: INITIAL_SOURCES,
          parserStatus: remoteVisionParser,
          onClose: noop,
          onAddPreset: noop,
          onAddCustom: () => null,
        }),
        locale,
      );
      assert.match(remoteHtml, /data-testid="local-parser-zero-key-badge"[^>]*data-guaranteed-offline="false"/);
      assert.match(remoteHtml, /Gemini Multimodal \+ Remote Layout/);
      assert.doesNotMatch(remoteHtml, /Zero paid API keys required|无需付费 API Key/);
    }
  });

  it('prefers actualParserSource over parserProvenance and renders fallback indicator + fallbackReason in SourcesStage (B29)', () => {
    const slices: DataSlice[] = [
      {
        ...INITIAL_SLICES[0]!,
        id: 'SLC-FALLBACK-1',
        structuredPayload: {
          actualParserSource: 'builtin_local',
          parserMode: 'builtin_local',
          parserProvenance: 'hybrid_vlm',
          fallbackOccurred: true,
          fallbackReason: 'Remote vision model timed out after 30s; fell back to local parser',
        },
      },
    ];

    for (const locale of ['en', 'zh'] as const) {
      const listHtml = renderWithProviders(
        React.createElement(SourcesStage, {
          projectId: CASE_04_PROJECT_ID,
          sources: INITIAL_SOURCES,
          slices,
          highlightedSliceId: null,
          sourceFilterId: null,
          modalityFilter: null,
          signalFilterId: null,
          activeSliceTheme: 'all',
          onUpdateFilters: noop,
          onResetFilters: noop,
        }),
        locale,
      );
      assert.match(
        listHtml,
        locale === 'en'
          ? /data-testid="slice-parser-provenance-SLC-FALLBACK-1"[^>]*>Local Parser</
          : /data-testid="slice-parser-provenance-SLC-FALLBACK-1"[^>]*>本地解析器</,
      );
      assert.doesNotMatch(listHtml, /Hybrid VLM|混合视觉解析/);
      assert.match(listHtml, /data-testid="slice-parser-fallback-SLC-FALLBACK-1"/);
      assert.match(listHtml, /Remote vision model timed out after 30s; fell back to local parser/);

      const detailHtml = renderWithProviders(
        React.createElement(SourcesStage, {
          projectId: CASE_04_PROJECT_ID,
          sources: INITIAL_SOURCES,
          slices,
          highlightedSliceId: 'SLC-FALLBACK-1',
          sourceFilterId: null,
          modalityFilter: null,
          signalFilterId: null,
          activeSliceTheme: 'all',
          onUpdateFilters: noop,
          onResetFilters: noop,
        }),
        locale,
      );
      assert.match(detailHtml, /data-testid="slice-parser-fallback-SLC-FALLBACK-1"/);
      assert.match(
        detailHtml,
        /data-testid="slice-parser-fallback-SLC-FALLBACK-1"[^>]*class="[^"]*text-\[var\(--tension-text\)\]/,
      );
      assert.doesNotMatch(
        detailHtml,
        /data-testid="slice-parser-fallback-SLC-FALLBACK-1"[^>]*text-\[var\(--tension\)\]/,
      );
      assert.match(
        detailHtml,
        /data-testid="slice-parser-fallback-reason-SLC-FALLBACK-1"[^>]*>Remote vision model timed out after 30s; fell back to local parser</,
      );
    }
  });

  it('wires getMcpInstallGuide, initialChannel/focusTarget, AddSourceModal parserStatus, and modelSetupEdited resets in App.tsx', () => {
    const appHtml = renderToStaticMarkup(React.createElement(App));
    assert.match(appHtml, /FieldNotes/);

    const appSource = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
    assert.match(appSource, /getMcpInstallGuide/);
    assert.match(appSource, /initialGuide=\{mcpInstallGuide\}/);
    assert.match(appSource, /initialMode=\{pluginModalInitialMode\}/);
    assert.match(appSource, /initialActiveHostId=\{pluginModalInitialHostId\}/);
    assert.match(appSource, /initialChannel=\{modelSetupInitialChannel\}/);
    assert.match(appSource, /focusTarget=\{modelSetupFocusTarget\}/);
    assert.match(appSource, /parserStatus=\{modelStatus\?\.parserService \?\? null\}/);
    assert.match(appSource, /modelStatus=\{modelStatus\}/);
    assert.match(appSource, /modelSetupEdited\.current = false;/);
  });
});


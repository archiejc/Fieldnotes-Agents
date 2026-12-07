import type {
  AgentActionChip,
  PageUpdateNotice,
  ProviderKind,
  StageId,
  StudioState,
} from '../../src/domain/apiTypes';
import { createSkillToolDispatcher } from '../agent/skillTools';
import type { AppDatabase } from '../db/client';
import { startLoopbackMcpBridge, type LoopbackMcpHandle } from '../mcp/mcpLoopbackBridge';
import type { ManageableModelRouter } from '../providers/modelRouter';
import type { SkillRegistry } from '../skills/registry';
import type { BlobStorageAdapter } from '../storage/blobStorage';

export interface RunAutonomousAgentParams {
  db: AppDatabase;
  blobStorage: BlobStorageAdapter;
  modelRouter: ManageableModelRouter;
  skillRegistry: SkillRegistry;
  projectId: string;
  userMsgId: string;
  prompt: string;
  stage: StageId;
  selectedGraphItemId: string | null;
  initialWorkspace: StudioState;
  signal?: AbortSignal;
  emitStepPlan: (steps: string[], skillChain: string[]) => void;
  emitStepProgress: (stepLabel: string, skill: string) => void;
  emitStatePatch: (workspace: StudioState) => void;
  emitPageUpdate: (pageUpdate: PageUpdateNotice) => void;
  emitTokenDelta: (delta: string) => void;
}

export interface AutonomousAgentOutcome {
  handled: boolean;
  unsupportedFallback?: boolean;
  providerKind?: ProviderKind;
  replyText: string;
  latestWorkspace: StudioState | null;
  latestPageUpdate: PageUpdateNotice | null;
  latestArtifact: {
    artifactId: string;
    artifact: NonNullable<StudioState['latestArtifact']>;
    artifactMarkdown: string;
  } | null;
  actions: AgentActionChip[];
  executedSkills: string[];
  toolCallCount: number;
}

function buildAgentSystemPrompt(
  skillRegistry: SkillRegistry,
  initialWorkspace: StudioState,
  stage: StageId,
  selectedGraphItemId: string | null,
): string {
  const skillDescriptions = skillRegistry
    .listSkillMetadata()
    .map((m) => `- **${m.name}** (stage=${m.stage}, slot=${m.slot}): ${m.description}`)
    .join('\n');

  const focusedCount = initialWorkspace.slices.filter((sl) => sl.focused).length;
  const lensNames = (initialWorkspace.lenses ?? [])
    .map((l) => `${l.name} (${l.slug ?? l.id})`)
    .join(', ');

  return [
    'You are **FieldNotes Sidekick**, an autonomous multimodal qualitative-to-structured research agent.',
    'The frontend (`01 Curate`, `02 Ontology`, `03 Graph`) is a read-only / human-governance Liquid Glass projection layer; ALL workspace analysis, scoping, ontology induction, KG extraction, epistemic auditing, graph curation, and artifact synthesis are performed by invoking our registered FieldNotes Skill tools.',
    '',
    '### Registered SKILL.md Capabilities',
    skillDescriptions,
    '',
    '### Current Workspace State',
    `- Project: "${initialWorkspace.projectTitle ?? initialWorkspace.caseDossierTitle}"`,
    `- Active Stage View: ${stage}`,
    `- Sources: ${initialWorkspace.sources.length} total; Slices: ${focusedCount} focused / ${initialWorkspace.slices.length} total`,
    `- Ontology State: ${initialWorkspace.ontologyColdStart ? 'Cold-start (no lenses induced yet)' : `v${initialWorkspace.schemaVersion}, activeLens=${initialWorkspace.activeLens}, lenses=[${lensNames}]`}`,
    `- Knowledge Graph: ${initialWorkspace.entityTypes.length} entity types, ${initialWorkspace.relationTypes.length} relation types, ${(initialWorkspace.canonicalNodes ?? []).length} canonical nodes, ${initialWorkspace.relations.length} relations`,
    ...(selectedGraphItemId ? [`- Selected Graph Item: ${selectedGraphItemId}`] : []),
    '',
    '### Stage-Aware Automatic Skill Routing Rules',
    'Users never configure or name skills manually—they simply inspect 01 / 02 / 03 results and chat naturally with you. Automatically dispatch skills based on their active stage and intent:',
    `- Stage 01 (\`sources\`${stage === 'sources' ? ' — CURRENT' : ''}): Prefer \`run_curation_scoper\` for filtering/scoping clues (by data type: text, figures/images, tables, formulas, themes, signals, or semantic search). If the user asks from Stage 01 to build the ontology or extract the knowledge graph, execute \`run_ontology_architect\` -> \`run_kg_extractor_resolver\` -> \`run_epistemic_auditor\` directly—NEVER tell them to manually open Stage 02 or Stage 03 first.`,
    `- Stage 02 (\`ontology\`${stage === 'ontology' ? ' — CURRENT' : ''}): Prefer \`run_ontology_architect\` (cold-start 3-lens induction or incremental entity/relation dimension evolution) and automatically chain \`run_kg_extractor_resolver\` -> \`run_epistemic_auditor\` so downstream graph results stay synchronized.`,
    `- Stage 03 (\`studio\`${stage === 'studio' ? ' — CURRENT' : ''}): Prefer \`run_kg_extractor_resolver\`, \`run_epistemic_auditor\`, \`run_graph_curator\`, and \`run_grounded_synthesizer\`. If the project is still in ontology cold-start (\`ontologyColdStart=true\`) when the user asks to build/analyze the graph, run \`run_ontology_architect\` -> \`run_kg_extractor_resolver\` -> \`run_epistemic_auditor\` automatically so they immediately see the populated graph.`,
    '',
    '### Agent Operating Rules',
    '1. Read-Only Discussion vs Action Execution:',
    '   - If the researcher is asking to discuss a research plan, brainstorm methodology, compare sources/lenses, or ask questions, call ONLY read-only tools (`inspect_workspace`, `list_curated_slices`, `inspect_ontology_and_graph`, or `run_epistemic_auditor` with `readOnly=true`) and reply directly in clear prose.',
    '   - If the researcher asks you to execute workspace actions (filter Stage 01 slices, induce/evolve ontology, extract KG, audit gaps, govern nodes/edges, draft/rewrite a deliverable), invoke the corresponding FieldNotes Skill tool(s) and chain downstream tools cleanly (e.g., `run_ontology_architect` -> `run_kg_extractor_resolver` -> `run_epistemic_auditor`).',
    '2. Respect the Curate-First Gate: do NOT mutate ontology if 0 slices are focused unless you scope/restore slices first (`run_curation_scoper`).',
    '3. Ground every claim strictly in observed workspace tool results and answer in the SAME language as the researcher.',
  ].join('\n');
}

function buildConversationContextPrompt(
  initialWorkspace: StudioState,
  currentPrompt: string,
): string {
  const recentHistory = initialWorkspace.agentMessages
    .slice(-6)
    .map((m) => `- [${m.role === 'user' ? 'Researcher' : 'Sidekick'}]: ${m.text.slice(0, 240)}`);

  return [
    ...(recentHistory.length > 0 ? ['Recent Conversation:', ...recentHistory, ''] : []),
    `Researcher Message: ${currentPrompt}`,
  ].join('\n');
}

export async function runAutonomousAgentTurn(
  params: RunAutonomousAgentParams,
): Promise<AutonomousAgentOutcome> {
  const {
    db,
    blobStorage,
    modelRouter,
    skillRegistry,
    projectId,
    userMsgId,
    prompt,
    stage,
    selectedGraphItemId,
    initialWorkspace,
    signal,
    emitStepPlan,
    emitStepProgress,
    emitStatePatch,
    emitPageUpdate,
    emitTokenDelta,
  } = params;

  const isZh = /[\u4e00-\u9fff]/.test(prompt);
  const dispatcher = createSkillToolDispatcher({
    db,
    blobStorage,
    modelRouter,
    skillRegistry,
    projectId,
    userMsgId,
    signal,
    callbacks: {
      onStepProgress: (stepLabel, skill) => emitStepProgress(stepLabel, skill),
      onStatePatch: (ws) => emitStatePatch(ws),
      onPageUpdate: (pu) => emitPageUpdate(pu),
      onTokenDelta: (delta) => emitTokenDelta(delta),
    },
  });

  // Probe which provider will run this agent turn so CLI harnesses get an MCP bridge
  const deepKind = await modelRouter.getSlotProviderKind('deep_reasoning');
  const activeKind =
    deepKind ?? (await modelRouter.getSlotProviderKind('fast_extract'));

  if (!activeKind) {
    return {
      handled: false,
      replyText: '',
      latestWorkspace: null,
      latestPageUpdate: null,
      latestArtifact: null,
      actions: [],
      executedSkills: [],
      toolCallCount: 0,
    };
  }

  const runtimeLabel =
    activeKind === 'antigravity_acp'
      ? 'antigravity-acp'
      : activeKind === 'codex_cli'
        ? 'codex-cli'
        : 'agent-harness';

  emitStepPlan(
    isZh
      ? [
          `初始化 Sidekick 自主 Agent 运行时（${runtimeLabel}）…`,
          '按需调度 FieldNotes Skills & MCP 工具链执行…',
        ]
      : [
          `Initializing autonomous Sidekick agent runtime (${runtimeLabel})…`,
          'Selecting & executing FieldNotes Skill tools cleanly…',
        ],
    [runtimeLabel],
  );
  emitStepProgress(
    isZh
      ? `正在通过 ${runtimeLabel} 分析任务并选择 Skills…`
      : `Reasoning with ${runtimeLabel} to select FieldNotes skills…`,
    runtimeLabel,
  );

  let mcpBridge: LoopbackMcpHandle | null = null;
  if (activeKind === 'antigravity_acp' || activeKind === 'codex_cli') {
    mcpBridge = await startLoopbackMcpBridge(dispatcher);
  }

  try {
    const systemInstruction = buildAgentSystemPrompt(
      skillRegistry,
      initialWorkspace,
      stage,
      selectedGraphItemId,
    );
    const userPrompt = buildConversationContextPrompt(initialWorkspace, prompt);

    const dispatchRes = await modelRouter.runAgentTurn({
      preferredSlots: ['deep_reasoning', 'fast_extract'],
      systemInstruction,
      userPrompt,
      cwd: process.cwd(),
      tools: dispatcher.tools.map((t) => ({
        name: t.name,
        description: t.description,
        parametersJsonSchema: t.jsonSchema,
      })),
      mcpServer: mcpBridge
        ? {
            name: 'fieldnotes',
            command: mcpBridge.stdioCommand.command,
            args: mcpBridge.stdioCommand.args,
            env: mcpBridge.stdioCommand.env,
          }
        : undefined,
      maxSteps: 6,
      signal,
      onToolCall: async (name, args) => {
        const res = await dispatcher.executeTool(name, args);
        return res.result;
      },
      onTextDelta: (delta) => emitTokenDelta(delta),
      onExternalToolUpdate: (info) => {
        emitStepProgress(`${info.toolName} (${info.status})`, info.toolName);
      },
      onExternalPlanUpdate: (steps) => {
        if (steps.length > 0) {
          emitStepPlan(steps, [runtimeLabel]);
        }
      },
    });

    if (!dispatchRes.handled && dispatchRes.unsupportedFallback) {
      return {
        handled: false,
        unsupportedFallback: true,
        providerKind: dispatchRes.providerKind,
        replyText: '',
        latestWorkspace: null,
        latestPageUpdate: null,
        latestArtifact: null,
        actions: [],
        executedSkills: [],
        toolCallCount: 0,
      };
    }

    const totalToolCalls =
      dispatchRes.toolCallCount +
      (mcpBridge ? mcpBridge.mcpCallCount() : dispatcher.state.executedTools.length);

    return {
      handled: true,
      providerKind: dispatchRes.providerKind,
      replyText:
        dispatchRes.replyText.trim() ||
        (dispatcher.state.executedTools.length > 0
          ? dispatcher.state.executedTools.map((t) => `- ${t.summary}`).join('\n')
          : 'Completed.'),
      latestWorkspace: dispatcher.state.latestWorkspace,
      latestPageUpdate: dispatcher.state.latestPageUpdate,
      latestArtifact: dispatcher.state.latestArtifact,
      actions: dispatcher.state.collectedActions,
      executedSkills: dispatcher.state.executedSkills,
      toolCallCount: totalToolCalls,
    };
  } finally {
    if (mcpBridge) {
      await mcpBridge.close().catch(() => undefined);
    }
  }
}

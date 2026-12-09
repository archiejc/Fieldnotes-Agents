import type {
  AgentActionChip,
  CliHarnessProviderKind,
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

export const CLI_HARNESS_RUNTIME_LABELS: Readonly<
  Record<CliHarnessProviderKind, string>
> = {
  codex_cli: 'codex-cli',
  antigravity_acp: 'antigravity-acp',
  pi_cli: 'local-deploy',
  claude_cli: 'claude-cli',
  dsh_cli: 'deepseek-harness',
};

export function isCliHarnessProviderKind(
  kind: ProviderKind | null | undefined,
): kind is CliHarnessProviderKind {
  return (
    kind === 'codex_cli' ||
    kind === 'antigravity_acp' ||
    kind === 'pi_cli' ||
    kind === 'claude_cli' ||
    kind === 'dsh_cli'
  );
}

/**
 * Detects English & Chinese Stage 03 (or cross-stage) Knowledge Graph build / extract /
 * rebuild / populate requests so Sidekick deterministically invokes `kg-extractor-resolver`
 * (preceded by `ontology-architect` if cold-start) instead of misrouting to `curation-scoper`
 * or read-only `epistemic-auditor`.
 */
export function detectStage03KgBuildIntent(
  prompt: string,
  stage: StageId = 'studio',
  workspace?: Pick<
    StudioState,
    | 'ontologyColdStart'
    | 'entityTypes'
    | 'relationTypes'
    | 'canonicalNodes'
    | 'relations'
  > | null,
): boolean {
  const head = (prompt || '').trim().slice(0, 600);
  if (!head || /^请问/.test(head)) {
    return false;
  }

  // Reject negations ("do not build ... yet", "先不要构建知识图谱", "暂不建图")
  if (
    /\b(?:do\s+not|don['\u2019]?t|does\s+not|did\s+not|can\s*not|can['\u2019]t|should\s+not|shouldn['\u2019]?t|would\s+not|will\s+not|won['\u2019]t|must\s+not|never|not\s+yet|no\s+need\s+to)\b|不要|不用|不必|先别|请勿|切勿|暂不/i.test(
      head,
    )
  ) {
    return false;
  }

  // Reject wh-interrogative & analytical diagnostic questions
  if (
    /\b(?:what|why|how|where|which|who|when|whether)\b|\b(?:verify|confirm|see|determine|check)\s+if\b|什么|哪些|哪个|哪儿|哪里|谁|多少|为什么|怎么|如何|是否|有没有|是不是|存不存在/i.test(
      head,
    )
  ) {
    return false;
  }

  // Reject single-edge governance ("build/create/add an edge between X and Y", "在...之间添加关系")
  if (
    /\b(?:add|create|build|connect)\b[\s\S]{0,36}\b(?:edge|link|relation|triple)\b[\s\S]{0,40}\b(?:between|from|to)\b/i.test(
      head,
    ) ||
    /(?:之间|从[^\n，,。！？]{1,24}到)[^\n。！？]{0,20}(?:添加|新增|建立|创建)(?:关系|连线|边|三元组)/.test(
      head,
    )
  ) {
    return false;
  }

  // Reject deliverable synthesis ("build research framework", "generate contradictions report", "生成研究框架")
  if (
    /\b(?:research\s+framework|analytical\s+framework|design\s+brief|intervention\s+brief|action\s+brief|contradictions?\s+(?:report|brief|summary)|tensions?\s+(?:report|brief|summary)|chronological\s+timeline|event\s+timeline|field\s+memo|synthesis\s+memo|deliverables?)\b|研究框架|分析框架|设计简报|干预简报|矛盾报告|张力报告|事件时间线|时序梳理|研究备忘录|交付物|综述/i.test(
      head,
    )
  ) {
    return false;
  }

  // Reject pure epistemic audit commands ("run epistemic audit on the graph", "对图谱进行认识论审计")
  if (
    /\b(?:epistemic\s+audit|evidence\s+audit|audit\s+(?:the\s+|our\s+|this\s+|current\s+)?(?:knowledge\s+)?graph)\b|认识论审计|证据审计|图谱审计/i.test(
      head,
    ) &&
    !/\b(?:build|rebuild|extract|re-extract|populate|construct)\b|构建|重建|重新建图|提取|抽取|填充/i.test(
      head,
    )
  ) {
    return false;
  }

  // Strip leading English prepositional/lens scopes and polite command wrappers
  const strippedEn = head
    .replace(
      /^(?:(?:under|in|on|within|using|with|from|across|based\s+on)\s+[^,\n.!?]{1,64},\s*)+/i,
      '',
    )
    .replace(
      /^(?:(?:please|kindly|now|just|ok|okay|so|go\s+ahead\s+and|let['\u2019]?s|let\s+us|(?:can|could|would|will)\s+you(?:\s+please)?|help\s+(?:me|us)(?:\s+to)?|i\s+(?:want|need|would\s+like)(?:\s+you)?\s+to)\s*,?\s*)+/i,
      '',
    )
    .trim();

  const matchesEn =
    /^(?:one[-\s]?click\s+)?(?:re[-\s]?build|re[-\s]?extract|re[-\s]?generate|build|extract|generate|construct|populate|refresh)\b[^\n.!?]{0,64}\b(?:knowledge\s+graph|kg\b|(?:(?:the|our|this|current|project|full|entire|stage\s*0?3)\s+){0,2}graph\b(?!\s+(?:filter|highlight|deliverable|report|brief|memo)\b)|(?:(?:all|the|canonical|grounded|observed)\s+){0,2}(?:entities|nodes)\s*(?:,|&|\band\b|\bwith\b|\bplus\b)\s*(?:(?:all|the|observed|directed|canonical)\s+){0,2}(?:relations|relationships|edges|triples|links))\b/i.test(
      strippedEn,
    ) ||
    /^(?:start|run|execute|trigger)\s+(?:(?:an?|the|one[-\s]?click|full)\s+){0,3}(?:knowledge\s+graph|kg|graph)\s+(?:build|building|extraction|generation|reconstruction)\b/i.test(
      strippedEn,
    ) ||
    (stage === 'studio' &&
      (workspace?.canonicalNodes?.length ?? 0) === 0 &&
      /^(?:one[-\s]?click\s+)?(?:extract|populate)\s+(?:(?:all|the|canonical|grounded)\s+){0,2}(?:entities|nodes|triples)\b/i.test(
        strippedEn,
      ));

  if (matchesEn) {
    return true;
  }

  // Strip leading Chinese polite / scope / source-slice preambles
  const strippedZh = head
    .replace(
      /^(?:(?:在|从|基于|根据|结合|使用|利用|用|通过|针对)[^\n，,。！？]{1,40}?(?:(?:视角|透镜|课题|项目|工作区|阶段|切片|线索|材料|文献|论文|数据源)(?:下|中|里|内|上)?\s*[，,]?\s*|[，,]\s*))+/,
      '',
    )
    .replace(
      /^(?:(?:请(?!问)(?:你|您)?|麻烦(?:你|您)?|劳驾|能否|可否|可以|能不能|可不可以|你能|您能|你可以|您可以|能够|能|帮忙|帮我们|帮我|替我们|替我|给我们|给我|现在|先|直接|马上|立即|立刻)\s*[，,]?\s*)+/,
      '',
    )
    .trim();

  const matchesZh =
    /^(?:一键\s*)?(?:(?:开始|立即|直接|自动)\s*)?(?:重新|再次)?\s*(?:建图)(?=$|[。！？.!?\s]|吗|吧)/.test(
      strippedZh,
    ) ||
    /^(?:一键\s*)?(?:(?:开始|立即|直接|自动)\s*)?(?:重新|再次)?\s*(?:构建|提取|抽取|生成|建立|搭建|填充|重建|刷新)[^\n。！？]{0,32}(?:知识图谱|图谱|(?:规范)?(?:实体|节点)(?:与|和|及|以及|、)(?:观测)?(?:关系|连线|三元组))/.test(
      strippedZh,
    ) ||
    /^(?:把|将)[^\n。！？]{0,24}(?:知识图谱|图谱)\s*(?:一键\s*)?(?:重新\s*)?(?:构建|建立|搭建|提取|抽取|生成|填充|重建)/.test(
      strippedZh,
    );

  return matchesZh;
}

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

export function buildAgentSystemPrompt(
  skillRegistry: SkillRegistry,
  initialWorkspace: StudioState,
  stage: StageId,
  selectedGraphItemId: string | null,
  currentPrompt?: string,
): string {
  const skillDescriptions = skillRegistry
    .listSkillMetadata()
    .map((m) => `- **${m.name}** (stage=${m.stage}, slot=${m.slot}): ${m.description}`)
    .join('\n');

  const focusedCount = initialWorkspace.slices.filter((sl) => sl.focused).length;
  const lensNames = (initialWorkspace.lenses ?? [])
    .map((l) => `${l.name} (${l.slug ?? l.id})`)
    .join(', ');
  const isKgBuildRequest = currentPrompt
    ? detectStage03KgBuildIntent(currentPrompt, stage, initialWorkspace)
    : false;
  const needsColdStart =
    initialWorkspace.ontologyColdStart ||
    initialWorkspace.entityTypes.length === 0 ||
    initialWorkspace.relationTypes.length === 0;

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
    `- Stage 03 (\`studio\`${stage === 'studio' ? ' — CURRENT' : ''}): Prefer \`run_kg_extractor_resolver\`, \`run_epistemic_auditor\`, \`run_graph_curator\`, and \`run_grounded_synthesizer\`. On ANY Knowledge Graph build / extract / rebuild / populate request (e.g., "build knowledge graph", "extract entities and relations", "rebuild graph", "构建知识图谱", "一键构建知识图谱", "生成知识图谱", "提取图谱", "重新建图"), MUST invoke \`run_kg_extractor_resolver\` (preceded by \`run_ontology_architect\` with \`mode="induce_lenses"\` when \`ontologyColdStart=true\` or 0 entity/relation types exist) and then chain \`run_epistemic_auditor\` — NEVER misroute KG build requests to \`run_curation_scoper\` or to read-only \`run_epistemic_auditor\`.`,
    `- Stage 04 (\`synthesis\`${stage === 'synthesis' ? ' — CURRENT' : ''}): Independent widescreen synthesis & deliverable workbench. Prefer \`run_grounded_synthesizer\` for drafting or section-level refinement grounded in KG entities/edges, and read-only \`run_epistemic_auditor\` when auditing gaps or evidence provenance.`,
    ...(isKgBuildRequest
      ? [
          '',
          '### Active Turn Routing Override (KG Build Intent Detected)',
          needsColdStart
            ? '- The user explicitly requested building/extracting the Knowledge Graph while ontology is in cold-start. Execute `run_ontology_architect` (`mode="induce_lenses"`) -> `run_kg_extractor_resolver` (`mode="full"`) -> `run_epistemic_auditor` (`readOnly=false`). Do NOT call `run_curation_scoper`.'
            : '- The user explicitly requested building/extracting the Knowledge Graph. Execute `run_kg_extractor_resolver` (`mode="full"`) -> `run_epistemic_auditor` (`readOnly=false`). Do NOT call `run_curation_scoper` or stop after read-only `run_epistemic_auditor`.',
        ]
      : []),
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
    stage,
    userMsgId,
    signal,
    callbacks: {
      onStepProgress: (stepLabel, skill) => emitStepProgress(stepLabel, skill),
      onStatePatch: (ws) => emitStatePatch(ws),
      onPageUpdate: (pu) => emitPageUpdate(pu),
      onTokenDelta: (delta) => emitTokenDelta(delta),
    },
  });

  // Probe which provider will run this agent turn so all 5 CLI harnesses get an MCP bridge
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

  const runtimeLabel = isCliHarnessProviderKind(activeKind)
    ? CLI_HARNESS_RUNTIME_LABELS[activeKind]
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
  if (isCliHarnessProviderKind(activeKind)) {
    mcpBridge = await startLoopbackMcpBridge(dispatcher);
  }

  try {
    const systemInstruction = buildAgentSystemPrompt(
      skillRegistry,
      initialWorkspace,
      stage,
      selectedGraphItemId,
      prompt,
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

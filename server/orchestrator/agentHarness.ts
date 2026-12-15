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
import {
  buildDomainProtocolPrompt,
  buildInvariantContractPrompt,
} from '../harness/invDomContracts';
import { retrieveDomainExperiencesForTurn } from '../harness/experienceStore';
import {
  createStreamingSurfaceSanitizer,
  sanitizeResearcherSurfaceText,
} from '../harness/surfaceSanitizer';
import {
  classifyTurnWritePolicy,
  detectStage03GovernanceAdjudicationIntent,
  detectStage04SynthesisIntent,
  hasConditionalOrDeferredQualifier,
  hasNegatedDirective,
  isReportExplanationOrReadOnlyInquiry,
  isUnpunctuatedOrExplicitQuestion,
} from './stageIntentDetectors';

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

  if (
    hasNegatedDirective(head) ||
    hasConditionalOrDeferredQualifier(head) ||
    isReportExplanationOrReadOnlyInquiry(head) ||
    isUnpunctuatedOrExplicitQuestion(head, stage)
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

  // Reject deliverable synthesis ("build research framework", "generate contradictions report", "Draft an Executive Bid...", "撰写现状调研报告")
  if (
    /\b(?:research\s+framework|analytical\s+framework|design\s+brief|intervention\s+brief|action\s+brief|contradictions?\s+(?:report|brief|summary)|tensions?\s+(?:report|brief|summary)|chronological\s+timeline|event\s+timeline|field\s+memo|synthesis\s+memo|deliverables?)\b|研究框架|分析框架|设计简报|干预简报|矛盾报告|张力报告|事件时间线|时序梳理|研究备忘录|交付物|综述/i.test(
      head,
    ) ||
    detectStage04SynthesisIntent(head, stage) !== null ||
    detectStage03GovernanceAdjudicationIntent(head, stage)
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
  const turnPolicy = classifyTurnWritePolicy(currentPrompt ?? '', stage, false);
  const isKgBuildRequest =
    !turnPolicy.readOnly && currentPrompt
      ? detectStage03KgBuildIntent(currentPrompt, stage, initialWorkspace)
      : false;
  const stage04Match =
    !turnPolicy.readOnly && currentPrompt
      ? detectStage04SynthesisIntent(currentPrompt, stage, initialWorkspace.latestArtifact)
      : null;
  const isStage03Adjudication =
    !turnPolicy.readOnly && currentPrompt
      ? detectStage03GovernanceAdjudicationIntent(currentPrompt, stage)
      : false;
  const needsColdStart =
    initialWorkspace.ontologyColdStart ||
    initialWorkspace.entityTypes.length === 0 ||
    initialWorkspace.relationTypes.length === 0;

  const invBlock = buildInvariantContractPrompt({
    stage,
    hasColdStartOntology: needsColdStart,
    includeMcpBoundary: true,
    maxStageAttempts: 2,
  });
  const domBlock = buildDomainProtocolPrompt({
    stage,
    taskKind: stage04Match
      ? 'synthesis'
      : isStage03Adjudication
        ? 'governance'
        : isKgBuildRequest
          ? 'kg_extraction'
          : 'general',
  });

  return [
    'You are **FieldNotes Sidekick**, an autonomous multimodal research agent.',
    'Frontend stages (`01 Curate`, `02 Ontology`, `03 Graph`, `04 Synthesis`) are governed projection views; all scoping, ontology induction, KG extraction, epistemic auditing, graph curation, and synthesis run via our FieldNotes Skill tools.',
    '',
    '### Registered SKILL.md Capabilities',
    skillDescriptions,
    '',
    '### Current Workspace State',
    `- Project: "${initialWorkspace.projectTitle ?? initialWorkspace.caseDossierTitle}" | Stage: ${stage}`,
    `- Sources: ${initialWorkspace.sources.length} | Slices: ${focusedCount}/${initialWorkspace.slices.length} focused`,
    `- Ontology: ${initialWorkspace.ontologyColdStart ? 'Cold-start' : `v${initialWorkspace.schemaVersion}, lens=${initialWorkspace.activeLens}, [${lensNames}]`}`,
    `- KG: ${initialWorkspace.entityTypes.length} E-types, ${initialWorkspace.relationTypes.length} R-types, ${(initialWorkspace.canonicalNodes ?? []).length} nodes, ${initialWorkspace.relations.length} edges`,
    ...(selectedGraphItemId ? [`- Selected Graph Item: ${selectedGraphItemId}`] : []),
    '',
    '### Stage-Aware Skill Routing',
    `- Stage 01 (\`sources\`${stage === 'sources' ? ' — CURRENT' : ''}): Use \`run_curation_scoper\` for filtering clues; run \`run_ontology_architect\` -> \`run_kg_extractor_resolver\` -> \`run_epistemic_auditor\` when asked to build ontology or KG.`,
    `- Stage 02 (\`ontology\`${stage === 'ontology' ? ' — CURRENT' : ''}): Use \`run_ontology_architect\` then chain \`run_kg_extractor_resolver\` -> \`run_epistemic_auditor\`.`,
    `- Stage 03 (\`studio\`${stage === 'studio' ? ' — CURRENT' : ''}): Use \`run_kg_extractor_resolver\` (preceded by \`run_ontology_architect\` if cold-start) for KG builds, \`run_graph_curator\` for entity/edge edits & confirmations, \`run_epistemic_auditor\` for gap/contradiction queries, and \`run_grounded_synthesizer\` for deliverables — NEVER misroute KG build requests to \`run_curation_scoper\`.`,
    `- Stage 04 (\`synthesis\`${stage === 'synthesis' ? ' — CURRENT' : ''}): Use \`run_grounded_synthesizer\` directly for drafting/rewriting grounded reports, briefs, and deliverables; read-only \`run_epistemic_auditor\` only for audit questions.`,
    ...(turnPolicy.readOnly
      ? [
          '',
          `### Active Turn Read-Only Guard (${turnPolicy.reason ?? 'read_only_inquiry'})`,
          '- This turn is a read-only, diagnostic, conditional, or negated request. Call ONLY read-only tools (`inspect_workspace`, `list_curated_slices`, `inspect_ontology_and_graph`, `run_epistemic_auditor` with `readOnly=true`). Do NOT invoke any workspace mutation tool.',
        ]
      : isKgBuildRequest
        ? [
            '',
            '### Active Turn Routing Override (KG Build Intent Detected)',
            needsColdStart
              ? '- Cold-start KG build requested: execute `run_ontology_architect` (`mode="induce_lenses"`) -> `run_kg_extractor_resolver` (`mode="full"`) -> `run_epistemic_auditor` (`readOnly=false`).'
              : '- KG build requested: execute `run_kg_extractor_resolver` (`mode="full"`) -> `run_epistemic_auditor` (`readOnly=false`). Do NOT stop at read-only `run_epistemic_auditor`.',
          ]
        : stage04Match
          ? [
              '',
              '### Active Turn Routing Override (Deliverable Synthesis)',
              `- Deliverable synthesis detected: invoke \`run_grounded_synthesizer\` (\`artifactKind="${stage04Match.kind}"\`) directly via local \`fieldnotes\` studio tools. NEVER invoke external connectors or stop after read-only audit tools.`,
            ]
          : isStage03Adjudication
            ? [
                '',
                '### Active Turn Routing Override (Edge Governance)',
                '- Edge confirmation/adjudication detected: invoke `run_graph_curator` directly to record researcher adjudication. NEVER misroute to `run_epistemic_auditor`.',
              ]
            : []),
    '',
    invBlock,
    '',
    domBlock,
    '',
    '### Operating Rules',
    '1. Discussion / read-only queries -> read-only tools (`inspect_workspace`, `list_curated_slices`, `inspect_ontology_and_graph`, `run_epistemic_auditor` with `readOnly=true`).',
    '2. Action requests -> execute matching Skill tool(s) and chain downstream tools cleanly.',
    '3. Respect Curate-First (no ontology/KG writes with 0 focused slices) and reply in the researcher’s language.',
  ].join('\n');
}

function buildConversationContextPrompt(
  initialWorkspace: StudioState,
  currentPrompt: string,
  stage: StageId,
): string {
  const recentHistory = initialWorkspace.agentMessages
    .slice(-6)
    .map((m) => `- [${m.role === 'user' ? 'Researcher' : 'Sidekick'}]: ${m.text.slice(0, 240)}`);

  const experienceCtx = retrieveDomainExperiencesForTurn({
    prompt: currentPrompt,
    stage,
    workspace: initialWorkspace,
  });

  return [
    ...(recentHistory.length > 0 ? ['Recent Conversation:', ...recentHistory, ''] : []),
    ...(!experienceCtx.isColdStart && experienceCtx.injectedPromptBlock
      ? [experienceCtx.injectedPromptBlock, '']
      : []),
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
  const turnWritePolicy = classifyTurnWritePolicy(prompt, stage, false);
  const streamSanitizer = createStreamingSurfaceSanitizer((cleanDelta) =>
    emitTokenDelta(cleanDelta),
  );
  const safeEmitStepPlan = (steps: string[], skillChain: string[]) =>
    emitStepPlan(
      steps.map((s) => sanitizeResearcherSurfaceText(s)),
      skillChain,
    );
  const safeEmitStepProgress = (stepLabel: string, skill: string) =>
    emitStepProgress(sanitizeResearcherSurfaceText(stepLabel), skill);
  const safeEmitPageUpdate = (pageUpdate: PageUpdateNotice) =>
    emitPageUpdate({
      ...pageUpdate,
      summary: sanitizeResearcherSurfaceText(pageUpdate.summary),
    });

  const dispatcher = createSkillToolDispatcher({
    db,
    blobStorage,
    modelRouter,
    skillRegistry,
    projectId,
    stage,
    userMsgId,
    readOnlyTurn: turnWritePolicy.readOnly,
    readOnlyReason: turnWritePolicy.reason,
    signal,
    callbacks: {
      onStepProgress: (stepLabel, skill) => safeEmitStepProgress(stepLabel, skill),
      onStatePatch: (ws) => emitStatePatch(ws),
      onPageUpdate: (pu) => safeEmitPageUpdate(pu),
      onTokenDelta: (delta) => streamSanitizer.push(delta),
    },
  });

  // Probe which provider will run this agent turn so all 5 CLI harnesses get an MCP bridge
  const deepKind = await modelRouter.getSlotProviderKind('deep_reasoning');
  const activeKind =
    deepKind ?? (await modelRouter.getSlotProviderKind('fast_extract'));

  if (!activeKind) {
    streamSanitizer.flush();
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

  safeEmitStepPlan(
    isZh
      ? [
          `初始化 Sidekick 自主 Agent 运行时（${runtimeLabel}）…`,
          '按需调度 FieldNotes 研究技能链执行…',
        ]
      : [
          `Initializing autonomous Sidekick agent runtime (${runtimeLabel})…`,
          'Selecting & executing FieldNotes research skills cleanly…',
        ],
    [runtimeLabel],
  );
  safeEmitStepProgress(
    isZh
      ? `正在通过 ${runtimeLabel} 分析任务并选择研究技能…`
      : `Reasoning with ${runtimeLabel} to select FieldNotes skills…`,
    runtimeLabel,
  );

  const stage04Match = turnWritePolicy.readOnly
    ? null
    : detectStage04SynthesisIntent(prompt, stage, initialWorkspace.latestArtifact);
  const isStage03Adjudication = turnWritePolicy.readOnly
    ? false
    : detectStage03GovernanceAdjudicationIntent(prompt, stage);

  const buildCommittedOutcome = (
    committedResult: Record<string, unknown>,
    fallbackSummary: string,
  ): AutonomousAgentOutcome => {
    const cleanReply = sanitizeResearcherSurfaceText(
      (typeof committedResult.replyText === 'string' && committedResult.replyText.trim()) ||
        dispatcher.state.executedTools.map((t) => `- ${t.summary}`).join('\n') ||
        fallbackSummary,
    );
    const cleanPageUpdate = dispatcher.state.latestPageUpdate
      ? {
          ...dispatcher.state.latestPageUpdate,
          summary: sanitizeResearcherSurfaceText(dispatcher.state.latestPageUpdate.summary),
        }
      : null;
    return {
      handled: true,
      providerKind: activeKind,
      replyText: cleanReply,
      latestWorkspace: dispatcher.state.latestWorkspace,
      latestPageUpdate: cleanPageUpdate,
      latestArtifact: dispatcher.state.latestArtifact,
      actions: dispatcher.state.collectedActions,
      executedSkills: dispatcher.state.executedSkills,
      toolCallCount: dispatcher.state.executedTools.length,
    };
  };

  const executeDirectStage03Or04Fallback = async (): Promise<AutonomousAgentOutcome | null> => {
    if (turnWritePolicy.readOnly) {
      return null;
    }
    if (stage04Match) {
      const priorCommitted = dispatcher.getCommittedWrite('run_grounded_synthesizer');
      if (priorCommitted) {
        return buildCommittedOutcome(
          priorCommitted.outcome.result,
          'Completed grounded deliverable synthesis.',
        );
      }
      if (dispatcher.hasExecutedTool('run_grounded_synthesizer')) {
        return buildCommittedOutcome({}, 'Retained existing deliverable baseline.');
      }
      const toolRes = await dispatcher.executeTool('run_grounded_synthesizer', {
        artifactKind: stage04Match.kind,
        instruction: prompt,
        targetSectionIndex: stage04Match.inferredSectionIndex ?? null,
      });
      if (!toolRes.ok) {
        return null;
      }
      return buildCommittedOutcome(
        toolRes.result ?? {},
        'Completed grounded deliverable synthesis.',
      );
    }
    if (isStage03Adjudication) {
      const priorCommitted = dispatcher.getCommittedWrite('run_graph_curator');
      if (priorCommitted) {
        return buildCommittedOutcome(
          priorCommitted.outcome.result,
          'Completed graph governance update.',
        );
      }
      if (dispatcher.hasExecutedTool('run_graph_curator')) {
        return buildCommittedOutcome({}, 'Completed graph governance check.');
      }
      const toolRes = await dispatcher.executeTool('run_graph_curator', {
        instruction: prompt,
        selectedGraphItemId,
      });
      if (!toolRes.ok) {
        return null;
      }
      return buildCommittedOutcome(
        toolRes.result ?? {},
        'Completed graph governance update.',
      );
    }
    return null;
  };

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
    const userPrompt = buildConversationContextPrompt(
      initialWorkspace,
      prompt,
      stage,
    );

    let dispatchRes;
    try {
      dispatchRes = await modelRouter.runAgentTurn({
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
        hasExternalSideEffects: () =>
          (mcpBridge ? mcpBridge.mcpCallCount() > 0 : false) ||
          dispatcher.hasCommittedWrite() ||
          dispatcher.state.executedTools.length > 0,
        onToolCall: async (name, args) => {
          const res = await dispatcher.executeTool(name, args);
          return res.result;
        },
        onTextDelta: (delta) => streamSanitizer.push(delta),
        onExternalToolUpdate: (info) => {
          safeEmitStepProgress(`${info.toolName} (${info.status})`, info.toolName);
        },
        onExternalPlanUpdate: (steps) => {
          if (steps.length > 0) {
            safeEmitStepPlan(steps, [runtimeLabel]);
          }
        },
      });
    } catch (turnErr) {
      const errMsg = turnErr instanceof Error ? turnErr.message : String(turnErr);
      if (
        !turnWritePolicy.readOnly &&
        !signal?.aborted &&
        /(?:interactive\s+approval|couldn['\u2019]?t\s+get\s+interactive\s+approval|approval\s+required)/i.test(
          errMsg,
        )
      ) {
        const directFallback = await executeDirectStage03Or04Fallback();
        if (directFallback) {
          return directFallback;
        }
      }
      throw turnErr;
    }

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

    if (
      !turnWritePolicy.readOnly &&
      !dispatcher.hasCommittedWrite() &&
      dispatcher.state.executedSkills.length === 0 &&
      (stage04Match || isStage03Adjudication)
    ) {
      const directFallback = await executeDirectStage03Or04Fallback();
      if (directFallback) {
        return directFallback;
      }
    }

    const totalToolCalls =
      dispatchRes.toolCallCount +
      (mcpBridge ? mcpBridge.mcpCallCount() : dispatcher.state.executedTools.length);

    const rawReply =
      dispatchRes.replyText.trim() ||
      (dispatcher.state.executedTools.length > 0
        ? dispatcher.state.executedTools.map((t) => `- ${t.summary}`).join('\n')
        : 'Completed.');

    const sanitizedPageUpdate = dispatcher.state.latestPageUpdate
      ? {
          ...dispatcher.state.latestPageUpdate,
          summary: sanitizeResearcherSurfaceText(dispatcher.state.latestPageUpdate.summary),
        }
      : null;

    return {
      handled: true,
      providerKind: dispatchRes.providerKind,
      replyText: sanitizeResearcherSurfaceText(rawReply),
      latestWorkspace: dispatcher.state.latestWorkspace,
      latestPageUpdate: sanitizedPageUpdate,
      latestArtifact: dispatcher.state.latestArtifact,
      actions: dispatcher.state.collectedActions,
      executedSkills: dispatcher.state.executedSkills,
      toolCallCount: totalToolCalls,
    };
  } finally {
    streamSanitizer.flush();
    if (mcpBridge) {
      await mcpBridge.close().catch(() => undefined);
    }
  }
}

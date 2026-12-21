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
import { buildDomainProtocolPrompt, buildInvariantContractPrompt } from '../harness/invDomContracts';
import { retrieveDomainExperiencesForTurn } from '../harness/experienceStore';
import { createStreamingSurfaceSanitizer, sanitizeResearcherSurfaceText } from '../harness/surfaceSanitizer';
import {
  classifyTurnWritePolicy,
  detectStage01SourceLifecycleIntent,
  detectStage03GovernanceAdjudicationIntent,
  detectStage04SynthesisIntent,
  hasConditionalOrDeferredQualifier,
  hasNegatedDirective,
  isReportExplanationOrReadOnlyInquiry,
  isUnpunctuatedOrExplicitQuestion,
} from './stageIntentDetectors';

export const CLI_HARNESS_RUNTIME_LABELS: Readonly<Record<CliHarnessProviderKind, string>> = {
  codex_cli: 'codex-cli',
  antigravity_acp: 'antigravity-acp',
  pi_cli: 'local-deploy',
  claude_cli: 'claude-cli',
  dsh_cli: 'deepseek-harness',
};

export function isCliHarnessProviderKind(
  kind: ProviderKind | null | undefined,
): kind is CliHarnessProviderKind {
  return Boolean(kind && kind in CLI_HARNESS_RUNTIME_LABELS);
}

export function detectStage03KgBuildIntent(
  prompt: string,
  stage: StageId = 'studio',
  workspace?: Pick<StudioState, 'ontologyColdStart' | 'entityTypes' | 'relationTypes' | 'canonicalNodes' | 'relations'> | null,
): boolean {
  const head = (prompt || '').trim().slice(0, 600);
  if (!head || /^请问/.test(head)) return false;
  if (
    hasNegatedDirective(head) ||
    hasConditionalOrDeferredQualifier(head) ||
    isReportExplanationOrReadOnlyInquiry(head) ||
    isUnpunctuatedOrExplicitQuestion(head, stage)
  ) return false;

  if (
    /\b(?:add|create|build|connect)\b[\s\S]{0,36}\b(?:edge|link|relation|triple)\b[\s\S]{0,40}\b(?:between|from|to)\b/i.test(head) ||
    /(?:之间|从[^\n，,。！？]{1,24}到)[^\n。！？]{0,20}(?:添加|新增|建立|创建)(?:关系|连线|边|三元组)/.test(head)
  ) return false;

  if (
    /\b(?:research\s+framework|analytical\s+framework|design\s+brief|intervention\s+brief|action\s+brief|contradictions?\s+(?:report|brief|summary)|tensions?\s+(?:report|brief|summary)|chronological\s+timeline|event\s+timeline|field\s+memo|synthesis\s+memo|deliverables?)\b|研究框架|分析框架|设计简报|干预简报|矛盾报告|张力报告|事件时间线|时序梳理|研究备忘录|交付物|综述/i.test(head) ||
    detectStage04SynthesisIntent(head, stage) !== null ||
    detectStage03GovernanceAdjudicationIntent(head, stage)
  ) return false;

  if (
    /\b(?:epistemic\s+audit|evidence\s+audit|audit\s+(?:the\s+|our\s+|this\s+|current\s+)?(?:knowledge\s+)?graph)\b|认识论审计|证据审计|图谱审计/i.test(head) &&
    !/\b(?:build|rebuild|extract|re-extract|populate|construct)\b|构建|重建|重新建图|提取|抽取|填充/i.test(head)
  ) return false;

  const strippedEn = head
    .replace(/^(?:(?:under|in|on|within|using|with|from|across|based\s+on)\s+[^,\n.!?]{1,64},\s*)+/i, '')
    .replace(/^(?:(?:please|kindly|now|just|ok|okay|so|go\s+ahead\s+and|let['\u2019]?s|let\s+us|(?:can|could|would|will)\s+you(?:\s+please)?|help\s+(?:me|us)(?:\s+to)?|i\s+(?:want|need|would\s+like)(?:\s+you)?\s+to)\s*,?\s*)+/i, '')
    .trim();

  if (
    /^(?:one[-\s]?click\s+)?(?:re[-\s]?build|re[-\s]?extract|re[-\s]?generate|build|extract|generate|construct|populate|refresh)\b[^\n.!?]{0,64}\b(?:knowledge\s+graph|kg\b|(?:(?:the|our|this|current|project|full|entire|stage\s*0?3)\s+){0,2}graph\b(?!\s+(?:filter|highlight|deliverable|report|brief|memo)\b)|(?:(?:all|the|canonical|grounded|observed)\s+){0,2}(?:entities|nodes)\s*(?:,|&|\band\b|\bwith\b|\bplus\b)\s*(?:(?:all|the|observed|directed|canonical)\s+){0,2}(?:relations|relationships|edges|triples|links))\b/i.test(strippedEn) ||
    /^(?:start|run|execute|trigger)\s+(?:(?:an?|the|one[-\s]?click|full)\s+){0,3}(?:knowledge\s+graph|kg|graph)\s+(?:build|building|extraction|generation|reconstruction)\b/i.test(strippedEn) ||
    (stage === 'studio' && (workspace?.canonicalNodes?.length ?? 0) === 0 && /^(?:one[-\s]?click\s+)?(?:extract|populate)\s+(?:(?:all|the|canonical|grounded)\s+){0,2}(?:entities|nodes|triples)\b/i.test(strippedEn))
  ) return true;

  const strippedZh = head
    .replace(/^(?:(?:在|从|基于|根据|结合|使用|利用|用|通过|针对)[^\n，,。！？]{1,40}?(?:(?:视角|透镜|课题|项目|工作区|阶段|切片|线索|材料|文献|论文|数据源)(?:下|中|里|内|上)?\s*[，,]?\s*|[，,]\s*))+/, '')
    .replace(/^(?:(?:请(?!问)(?:你|您)?|麻烦(?:你|您)?|劳驾|能否|可否|可以|能不能|可不可以|你能|您能|你可以|您可以|能够|能|帮忙|帮我们|帮我|替我们|替我|给我们|给我|现在|先|直接|马上|立即|立刻)\s*[，,]?\s*)+/, '')
    .trim();

  return (
    /^(?:一键\s*)?(?:(?:开始|立即|直接|自动)\s*)?(?:重新|再次)?\s*(?:建图)(?=$|[。！？.!?\s]|吗|吧)/.test(strippedZh) ||
    /^(?:一键\s*)?(?:(?:开始|立即|直接|自动)\s*)?(?:重新|再次)?\s*(?:构建|提取|抽取|生成|建立|搭建|填充|重建|刷新)[^\n。！？]{0,32}(?:知识图谱|图谱|(?:规范)?(?:实体|节点)(?:与|和|及|以及|、)(?:观测)?(?:关系|连线|三元组))/.test(strippedZh) ||
    /^(?:把|将)[^\n。！？]{0,24}(?:知识图谱|图谱)\s*(?:一键\s*)?(?:重新\s*)?(?:构建|建立|搭建|提取|抽取|生成|填充|重建)/.test(strippedZh)
  );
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
  const lensNames = (initialWorkspace.lenses ?? []).map((l) => `${l.name} (${l.slug ?? l.id})`).join(', ');
  const turnPolicy = classifyTurnWritePolicy(currentPrompt ?? '', stage, false);
  const srcLifecycle = currentPrompt ? detectStage01SourceLifecycleIntent(currentPrompt, stage) : null;
  const isKgBuild = !turnPolicy.readOnly && currentPrompt ? detectStage03KgBuildIntent(currentPrompt, stage, initialWorkspace) : false;
  const stage04 = !turnPolicy.readOnly && currentPrompt ? detectStage04SynthesisIntent(currentPrompt, stage, initialWorkspace.latestArtifact) : null;
  const isAdj = !turnPolicy.readOnly && currentPrompt ? detectStage03GovernanceAdjudicationIntent(currentPrompt, stage) : false;
  const needsColdStart =
    initialWorkspace.ontologyColdStart ||
    initialWorkspace.entityTypes.length === 0 ||
    initialWorkspace.relationTypes.length === 0;

  const overrideBlock = srcLifecycle?.kind === 'find_duplicates'
    ? [
        '',
        '### Active Turn Routing Override (Duplicate Check)',
        '- Call `find_duplicate_sources` directly (read-only) and summarize any duplicate groups. Do NOT invoke write tools.',
      ]
    : turnPolicy.readOnly
      ? [
          '',
          `### Active Turn Read-Only Guard (${turnPolicy.reason ?? 'read_only_inquiry'})`,
          '- This turn is a read-only, diagnostic, conditional, or negated request. Call ONLY read-only tools (`inspect_workspace`, `list_curated_slices`, `inspect_ontology_and_graph`, `find_duplicate_sources`, `run_epistemic_auditor` with `readOnly=true`). Do NOT invoke any workspace mutation tool.',
        ]
      : srcLifecycle
        ? [
            '',
            `### Active Turn Routing Override (Stage 01 Source Lifecycle: ${srcLifecycle.kind})`,
            srcLifecycle.kind === 'delete_duplicates'
              ? '- Call `find_duplicate_sources`, keep the earliest source per group, and call `delete_source` for duplicate copies only. Never route to `run_curation_scoper`.'
              : srcLifecycle.kind === 'delete_source'
                ? '- Call `delete_source` (soft-delete only; ask to clarify if missing/ambiguous). Never route to `run_curation_scoper`.'
                : '- Call `restore_source` (pass exact `sourceId` if given, or omit for most recent). Never route to `run_curation_scoper`.',
          ]
        : isKgBuild
          ? [
              '',
              '### Active Turn Routing Override (KG Build Intent Detected)',
              needsColdStart
                ? '- Cold-start KG build requested: execute `run_ontology_architect` (`mode="induce_lenses"`) -> `run_kg_extractor_resolver` (`mode="full"`) -> `run_epistemic_auditor` (`readOnly=false`).'
                : '- KG build requested: execute `run_kg_extractor_resolver` (`mode="full"`) -> `run_epistemic_auditor` (`readOnly=false`). Do NOT stop at read-only `run_epistemic_auditor`.',
            ]
          : stage04
            ? [
                '',
                '### Active Turn Routing Override (Deliverable Synthesis)',
                `- Deliverable synthesis detected: invoke \`run_grounded_synthesizer\` (\`artifactKind="${stage04.kind}"\`) directly via local \`fieldnotes\` studio tools. NEVER invoke external connectors or stop after read-only audit tools.`,
              ]
            : isAdj
              ? [
                  '',
                  '### Active Turn Routing Override (Edge Governance)',
                  '- Edge confirmation/adjudication detected: invoke `run_graph_curator` directly to record researcher adjudication. NEVER misroute to `run_epistemic_auditor`.',
                ]
              : [];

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
    `- Stage 01 (\`sources\`${stage === 'sources' ? ' — CURRENT' : ''}): Use \`run_curation_scoper\` for filtering clues; use \`find_duplicate_sources\` (read-only), \`delete_source\` (soft-delete + undo), and \`restore_source\` (by ID or latest) for source lifecycle — NEVER misroute dedup/delete/restore to \`run_curation_scoper\`.`,
    `- Stage 02 (\`ontology\`${stage === 'ontology' ? ' — CURRENT' : ''}): Use \`run_ontology_architect\` then chain \`run_kg_extractor_resolver\` -> \`run_epistemic_auditor\`.`,
    `- Stage 03 (\`studio\`${stage === 'studio' ? ' — CURRENT' : ''}): Use \`run_kg_extractor_resolver\` (preceded by \`run_ontology_architect\` if cold-start) for KG builds, \`run_graph_curator\` for entity/edge edits & confirmations, \`run_epistemic_auditor\` for gap/contradiction queries, and \`run_grounded_synthesizer\` for deliverables — NEVER misroute KG build requests to \`run_curation_scoper\`.`,
    `- Stage 04 (\`synthesis\`${stage === 'synthesis' ? ' — CURRENT' : ''}): Use \`run_grounded_synthesizer\` directly for drafting/rewriting grounded reports, briefs, and deliverables; read-only \`run_epistemic_auditor\` only for audit questions.`,
    ...overrideBlock,
    '',
    buildInvariantContractPrompt({ stage, hasColdStartOntology: needsColdStart, includeMcpBoundary: true, maxStageAttempts: 2 }),
    '',
    buildDomainProtocolPrompt({
      stage,
      taskKind: stage04 ? 'synthesis' : isAdj ? 'governance' : isKgBuild ? 'kg_extraction' : 'general',
    }),
    '',
    '### Operating Rules',
    '1. Discussion / read-only queries -> read-only tools (`inspect_workspace`, `list_curated_slices`, `inspect_ontology_and_graph`, `run_epistemic_auditor` with `readOnly=true`).',
    '2. Action requests -> execute matching Skill tool(s) and chain downstream tools cleanly.',
    '3. Respect Curate-First (no ontology/KG writes with 0 focused slices) and reply in the researcher’s language.',
  ].join('\n');
}

export async function runAutonomousAgentTurn(
  params: RunAutonomousAgentParams,
): Promise<AutonomousAgentOutcome> {
  const {
    db, blobStorage, modelRouter, skillRegistry, projectId, userMsgId,
    prompt, stage, selectedGraphItemId, initialWorkspace, signal,
    emitStepPlan, emitStepProgress, emitStatePatch, emitPageUpdate, emitTokenDelta,
  } = params;

  const isZh = /[\u4e00-\u9fff]/.test(prompt);
  const turnWritePolicy = classifyTurnWritePolicy(prompt, stage, false);
  const streamSanitizer = createStreamingSurfaceSanitizer(emitTokenDelta);
  const safeEmitPlan = (steps: string[], skillChain: string[]) =>
    emitStepPlan(steps.map(sanitizeResearcherSurfaceText), skillChain);
  const safeEmitProgress = (stepLabel: string, skill: string) =>
    emitStepProgress(sanitizeResearcherSurfaceText(stepLabel), skill);
  const safePageUpdate = (pu: PageUpdateNotice | null): PageUpdateNotice | null =>
    pu ? { ...pu, summary: sanitizeResearcherSurfaceText(pu.summary) } : null;

  const dispatcher = createSkillToolDispatcher({
    db, blobStorage, modelRouter, skillRegistry, projectId, stage, userMsgId,
    readOnlyTurn: turnWritePolicy.readOnly,
    readOnlyReason: turnWritePolicy.reason,
    signal,
    callbacks: {
      onStepProgress: safeEmitProgress,
      onStatePatch: emitStatePatch,
      onPageUpdate: (pu) => emitPageUpdate(safePageUpdate(pu)!),
      onTokenDelta: (d) => streamSanitizer.push(d),
    },
  });

  const activeKind =
    (await modelRouter.getSlotProviderKind('deep_reasoning')) ??
    (await modelRouter.getSlotProviderKind('fast_extract'));

  if (!activeKind) {
    streamSanitizer.flush();
    return { handled: false, replyText: '', latestWorkspace: null, latestPageUpdate: null, latestArtifact: null, actions: [], executedSkills: [], toolCallCount: 0 };
  }

  const runtimeLabel = isCliHarnessProviderKind(activeKind) ? CLI_HARNESS_RUNTIME_LABELS[activeKind] : 'agent-harness';
  safeEmitPlan(
    isZh
      ? [`初始化 Sidekick 自主 Agent 运行时（${runtimeLabel}）…`, '按需调度 FieldNotes 研究技能链执行…']
      : [`Initializing autonomous Sidekick agent runtime (${runtimeLabel})…`, 'Selecting & executing FieldNotes research skills cleanly…'],
    [runtimeLabel],
  );
  safeEmitProgress(
    isZh ? `正在通过 ${runtimeLabel} 分析任务并选择研究技能…` : `Reasoning with ${runtimeLabel} to select FieldNotes skills…`,
    runtimeLabel,
  );

  const srcLifecycle = detectStage01SourceLifecycleIntent(prompt, stage);
  const stage04 = turnWritePolicy.readOnly ? null : detectStage04SynthesisIntent(prompt, stage, initialWorkspace.latestArtifact);
  const isAdj = turnWritePolicy.readOnly ? false : detectStage03GovernanceAdjudicationIntent(prompt, stage);

  const buildOutcome = (replyRaw: string, providerKind: ProviderKind, toolCallCount: number): AutonomousAgentOutcome => ({
    handled: true,
    providerKind,
    replyText: sanitizeResearcherSurfaceText(replyRaw),
    latestWorkspace: dispatcher.state.latestWorkspace,
    latestPageUpdate: safePageUpdate(dispatcher.state.latestPageUpdate),
    latestArtifact: dispatcher.state.latestArtifact,
    actions: dispatcher.state.collectedActions,
    executedSkills: dispatcher.state.executedSkills,
    toolCallCount,
  });

  const runDirectFallback = async (): Promise<AutonomousAgentOutcome | null> => {
    if (srcLifecycle?.kind === 'find_duplicates') {
      const toolRes = await dispatcher.executeTool('find_duplicate_sources', {});
      if (!toolRes.ok) return null;
      const summary = typeof toolRes.result.summary === 'string' ? toolRes.result.summary : '';
      return buildOutcome(summary || 'Checked active sources for duplicates.', activeKind, dispatcher.state.executedTools.length);
    }
    if (turnWritePolicy.readOnly) return null;
    if (srcLifecycle?.kind === 'delete_duplicates') {
      const scanRes = await dispatcher.executeTool('find_duplicate_sources', {});
      if (!scanRes.ok) return null;
      const groups = Array.isArray(scanRes.result.duplicateGroups) ? scanRes.result.duplicateGroups as Array<{ sources?: Array<{ id: string; title: string }> }> : [];
      if (groups.length === 0) {
        const msg = isZh ? '未发现重复资料，未执行删除。' : 'No duplicate active sources were found. No changes were made.';
        return buildOutcome(msg, activeKind, dispatcher.state.executedTools.length);
      }
      const deletedLines: string[] = [];
      for (const g of groups) {
        const copies = (g.sources ?? []).slice(1);
        for (const c of copies) {
          const dRes = await dispatcher.executeTool('delete_source', { sourceId: c.id });
          if (dRes.ok && typeof dRes.result.summary === 'string') deletedLines.push(`- ${dRes.result.summary}`);
          else deletedLines.push(`- ${dRes.error ?? `Failed to delete ${c.id}`}`);
        }
      }
      return buildOutcome(deletedLines.join('\n'), activeKind, dispatcher.state.executedTools.length);
    }
    if (srcLifecycle?.kind === 'delete_source') {
      const hint = srcLifecycle.targetHint;
      const isId = Boolean(hint && /^SRC-/i.test(hint));
      const toolRes = await dispatcher.executeTool('delete_source', {
        sourceId: isId ? hint : null,
        query: !isId && hint ? hint : null,
      });
      const text = toolRes.ok
        ? (typeof toolRes.result.replyText === 'string' ? toolRes.result.replyText : String(toolRes.result.summary ?? ''))
        : (typeof toolRes.error === 'string' ? toolRes.error : String(toolRes.result.error ?? 'Could not delete source.'));
      return buildOutcome(text, activeKind, dispatcher.state.executedTools.length);
    }
    if (srcLifecycle?.kind === 'restore_source') {
      const toolRes = await dispatcher.executeTool('restore_source', { sourceId: srcLifecycle.sourceIdHint });
      const text = toolRes.ok
        ? (typeof toolRes.result.replyText === 'string' ? toolRes.result.replyText : String(toolRes.result.summary ?? ''))
        : (typeof toolRes.error === 'string' ? toolRes.error : String(toolRes.result.error ?? 'Could not restore source.'));
      return buildOutcome(text, activeKind, dispatcher.state.executedTools.length);
    }
    if (!stage04 && !isAdj) return null;
    const toolName = stage04 ? 'run_grounded_synthesizer' : 'run_graph_curator';
    const args = stage04
      ? { artifactKind: stage04.kind, instruction: prompt, targetSectionIndex: stage04.inferredSectionIndex ?? null }
      : { instruction: prompt, selectedGraphItemId };

    let resObj: Record<string, unknown>;
    const prior = dispatcher.getCommittedWrite(toolName);
    if (prior) {
      resObj = prior.outcome.result;
    } else if (dispatcher.hasExecutedTool(toolName)) {
      resObj = {};
    } else {
      const toolRes = await dispatcher.executeTool(toolName, args);
      if (!toolRes.ok) return null;
      resObj = toolRes.result ?? {};
    }
    const text =
      (typeof resObj.replyText === 'string' && resObj.replyText.trim()) ||
      dispatcher.state.executedTools.map((t) => `- ${t.summary}`).join('\n') ||
      (isZh
        ? '本轮未生成有效答复，请检查工作区状态后重试。'
        : 'No summary reply was produced; please verify workspace state before retrying.');
    return buildOutcome(text, activeKind, dispatcher.state.executedTools.length);
  };

  let mcpBridge: LoopbackMcpHandle | null = null;
  if (isCliHarnessProviderKind(activeKind)) mcpBridge = await startLoopbackMcpBridge(dispatcher);

  try {
    const recentHistory = initialWorkspace.agentMessages
      .slice(-6)
      .map((m) => `- [${m.role === 'user' ? 'Researcher' : 'Sidekick'}]: ${m.text.slice(0, 240)}`);
    const exp = retrieveDomainExperiencesForTurn({ prompt, stage, workspace: initialWorkspace });
    const userPrompt = [
      ...(recentHistory.length ? ['Recent Conversation:', ...recentHistory, ''] : []),
      ...(!exp.isColdStart && exp.injectedPromptBlock ? [exp.injectedPromptBlock, ''] : []),
      `Researcher Message: ${prompt}`,
    ].join('\n');

    let dispatchRes;
    try {
      dispatchRes = await modelRouter.runAgentTurn({
        preferredSlots: ['deep_reasoning', 'fast_extract'],
        systemInstruction: buildAgentSystemPrompt(skillRegistry, initialWorkspace, stage, selectedGraphItemId, prompt),
        userPrompt,
        cwd: process.cwd(),
        tools: dispatcher.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.jsonSchema })),
        mcpServer: mcpBridge
          ? { name: 'fieldnotes', command: mcpBridge.stdioCommand.command, args: mcpBridge.stdioCommand.args, env: mcpBridge.stdioCommand.env }
          : undefined,
        maxSteps: 6,
        signal,
        hasExternalSideEffects: () =>
          Boolean(mcpBridge?.mcpCallCount()) || dispatcher.hasCommittedWrite() || dispatcher.state.executedTools.length > 0,
        onToolCall: async (name, args) => (await dispatcher.executeTool(name, args)).result,
        onTextDelta: (delta) => streamSanitizer.push(delta),
        onExternalToolUpdate: (info) => safeEmitProgress(`${info.toolName} (${info.status})`, info.toolName),
        onExternalPlanUpdate: (steps) => { if (steps.length > 0) safeEmitPlan(steps, [runtimeLabel]); },
      });
    } catch (turnErr) {
      const msg = turnErr instanceof Error ? turnErr.message : String(turnErr);
      if (!turnWritePolicy.readOnly && !signal?.aborted && /(?:interactive\s+approval|couldn['\u2019]?t\s+get\s+interactive\s+approval|approval\s+required)/i.test(msg)) {
        const fb = await runDirectFallback();
        if (fb) return fb;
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
    const isClarifiableEmptyDelete =
      srcLifecycle?.kind === 'delete_source' && !srcLifecycle.targetHint && Boolean(dispatchRes.replyText.trim());
    if (
      (!turnWritePolicy.readOnly && !isClarifiableEmptyDelete && !dispatcher.hasCommittedWrite() && dispatcher.state.executedSkills.length === 0) ||
      (srcLifecycle?.kind === 'find_duplicates' && dispatcher.state.executedTools.length === 0 && !dispatchRes.replyText.trim())
    ) {
      const fb = await runDirectFallback();
      if (fb) return fb;
    }

    const totalToolCalls = dispatchRes.toolCallCount + (mcpBridge ? mcpBridge.mcpCallCount() : dispatcher.state.executedTools.length);
    let rawReply = dispatchRes.replyText.trim();
    if (!rawReply) {
      const okTools = dispatcher.state.executedTools.filter((t) => t.ok);
      const failTools = dispatcher.state.executedTools.filter((t) => !t.ok);
      if (okTools.length > 0 && failTools.length === 0) {
        rawReply = okTools.map((t) => `- ${t.summary}`).join('\n');
      } else if (okTools.length > 0 && failTools.length > 0) {
        rawReply = [
          ...okTools.map((t) => `- ${t.summary}`),
          ...failTools.map((t) => `- ${isZh ? '未完成' : 'Failed'}: ${t.error || t.summary}`),
        ].join('\n');
      } else if (failTools.length > 0) {
        rawReply = isZh
          ? `本轮操作未能完成，未提交有效改动：\n${failTools.map((t) => `- ${t.error || t.summary}`).join('\n')}`
          : `No workspace changes were committed because all attempted tool calls failed:\n${failTools.map((t) => `- ${t.error || t.summary}`).join('\n')}`;
      } else {
        rawReply = isZh
          ? '本轮未生成有效答复，也未对工作区执行任何改动。请换一种更明确的表述，或直接指定要处理的资料、本体或图谱对象。'
          : 'No reply was generated and no workspace changes were made in this turn. Please rephrase or specify the exact source, ontology item, or graph element to act on.';
      }
    }
    return buildOutcome(rawReply, dispatchRes.providerKind, totalToolCalls);
  } finally {
    streamSanitizer.flush();
    await mcpBridge?.close().catch(() => undefined);
  }
}

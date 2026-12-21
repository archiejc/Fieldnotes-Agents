import type {
  AgentActionChip,
  CliHarnessProviderKind,
  PageUpdateNotice,
  ProviderKind,
  StageId,
  StudioState,
} from '../../src/domain/apiTypes';
import { and, asc, eq, isNotNull, isNull } from 'drizzle-orm';
import { createSkillToolDispatcher } from '../agent/skillTools';
import { schema, type AppDatabase } from '../db/client';
import { matchSourcesByTargetCandidates, softDeleteConfirmedDuplicateSourcesInDb } from '../db/sourceLifecycle';
import { startLoopbackMcpBridge, type LoopbackMcpHandle } from '../mcp/mcpLoopbackBridge';
import type { ManageableModelRouter } from '../providers/modelRouter';
import type { SkillRegistry } from '../skills/registry';
import type { BlobStorageAdapter } from '../storage/blobStorage';
import { buildDomainProtocolPrompt, buildInvariantContractPrompt } from '../harness/invDomContracts';
import { retrieveDomainExperiencesForTurn } from '../harness/experienceStore';
import { createStreamingSurfaceSanitizer, sanitizeResearcherSurfaceText } from '../harness/surfaceSanitizer';
import {
  classifyTurnWritePolicy,
  detectStage01BlockedDeleteGuard,
  detectStage01SourceLifecycleIntent,
  detectStage03GovernanceAdjudicationIntent,
  detectStage04SynthesisIntent,
  getSourceTargetCandidates,
  hasConditionalOrDeferredQualifier,
  hasNegatedDirective,
  isReportExplanationOrReadOnlyInquiry,
  isUnpunctuatedOrExplicitQuestion,
  type SourceTargetCandidate,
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
              ? srcLifecycle.hasCustomRetention
                ? '- User requested a custom retention rule. Do NOT delete any source; ask which exact source ID to remove.'
                : '- Call `find_duplicate_sources`; keep earliest in confirmed (`suspected=false`) groups only and never auto-delete `suspected=true` groups.'
              : srcLifecycle.kind === 'delete_source'
                ? '- Call `delete_source` with locked `targetMode` (`id`/`title`); never substitute or route to `run_curation_scoper`.'
                : '- Call `restore_source` with locked `targetMode` (`id`/`title` or latest). Never route to `run_curation_scoper`.',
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
  const srcLifecycle = detectStage01SourceLifecycleIntent(prompt, stage);
  const targetCandidates = getSourceTargetCandidates(srcLifecycle);
  const blockedDeleteGuard = detectStage01BlockedDeleteGuard(prompt, stage);
  const hasDeleteTarget =
    srcLifecycle?.kind === 'delete_source' &&
    Boolean(srcLifecycle.targetMode && srcLifecycle.targetValue);
  const allowSourceDelete = !turnWritePolicy.readOnly && hasDeleteTarget;
  const streamSanitizer = createStreamingSurfaceSanitizer(emitTokenDelta);
  const safeEmitPlan = (steps: string[], skillChain: string[]) =>
    emitStepPlan(steps.map(sanitizeResearcherSurfaceText), skillChain);
  const safeEmitProgress = (stepLabel: string, skill: string) =>
    emitStepProgress(sanitizeResearcherSurfaceText(stepLabel), skill);
  const safePageUpdate = (pu: PageUpdateNotice | null): PageUpdateNotice | null =>
    pu ? { ...pu, summary: sanitizeResearcherSurfaceText(pu.summary) } : null;

  const activeKind =
    (await modelRouter.getSlotProviderKind('deep_reasoning')) ??
    (await modelRouter.getSlotProviderKind('fast_extract'));

  if (!activeKind) {
    streamSanitizer.flush();
    return { handled: false, replyText: '', latestWorkspace: null, latestPageUpdate: null, latestArtifact: null, actions: [], executedSkills: [], toolCallCount: 0 };
  }

  let resolvedTargetSourceId: string | null = null;
  let matchedCandidate: SourceTargetCandidate | null = null;
  let ambiguousSourceReply: string | null = null;

  if (
    !turnWritePolicy.readOnly &&
    targetCandidates.length > 0 &&
    (srcLifecycle?.kind === 'delete_source' || srcLifecycle?.kind === 'restore_source')
  ) {
    signal?.throwIfAborted();
    const isDelete = srcLifecycle.kind === 'delete_source';
    const candidatePool = await db
      .select({ id: schema.sources.id, title: schema.sources.title, filename: schema.sources.filename })
      .from(schema.sources)
      .where(
        and(
          eq(schema.sources.projectId, projectId),
          eq(schema.sources.isStagedPreset, false),
          isDelete ? isNull(schema.sources.deletedAt) : isNotNull(schema.sources.deletedAt),
        ),
      )
      .orderBy(asc(schema.sources.sortOrder), asc(schema.sources.createdAt));
    const matched = matchSourcesByTargetCandidates(candidatePool, targetCandidates);
    if (matched.length > 1) {
      const targetLabel = srcLifecycle.targetValue?.trim() || targetCandidates[0]!.targetValue;
      const list = matched
        .slice(0, 8)
        .map((m) => (isZh ? `- 「${m.title}」（${m.id}，${m.filename}）` : `- "${m.title}" (${m.id}, ${m.filename})`))
        .join('\n');
      ambiguousSourceReply = isDelete
        ? (isZh
            ? `「${targetLabel}」匹配到 ${matched.length} 份活跃资料，存在歧义，未执行任何删除。请用书名号/引号包裹完整标题（如《完整标题》或 "..."），或提供明确资料 ID：\n${list}`
            : `"${targetLabel}" matched ${matched.length} active sources (ambiguous; no changes made). Please wrap the exact title in quotes ("..." / 《...》) or provide the exact source ID:\n${list}`)
        : (isZh
            ? `回收站中有 ${matched.length} 份匹配「${targetLabel}」的资料，存在歧义，未执行恢复。请用书名号/引号包裹完整标题（如《完整标题》或 "..."），或指定明确资料 ID：\n${list}`
            : `${matched.length} trashed sources matched "${targetLabel}" (ambiguous; no changes made). Please wrap the exact title in quotes ("..." / 《...》) or specify the exact source ID:\n${list}`);
    } else if (matched.length === 1) {
      const onlyMatch = matched[0]!;
      resolvedTargetSourceId = onlyMatch.id;
      matchedCandidate = targetCandidates.find((c) => matchSourcesByTargetCandidates([onlyMatch], [c]).length === 1) ?? targetCandidates[0]!;
    }
  }

  const dispatcher = createSkillToolDispatcher({
    db, blobStorage, modelRouter, skillRegistry, projectId, stage, userMsgId,
    readOnlyTurn: turnWritePolicy.readOnly,
    readOnlyReason: turnWritePolicy.reason,
    allowSourceDelete,
    sourceWrite: allowSourceDelete && srcLifecycle?.kind === 'delete_source'
      ? {
          tool: 'delete_source',
          targetMode: srcLifecycle.targetMode,
          sourceId: srcLifecycle.targetMode === 'id' ? srcLifecycle.targetValue : null,
          query: srcLifecycle.targetMode === 'title' ? srcLifecycle.targetValue : null,
          targetCandidates: targetCandidates.length > 0 ? targetCandidates : null,
          resolvedSourceId: resolvedTargetSourceId,
        }
      : srcLifecycle?.kind === 'restore_source' && !turnWritePolicy.readOnly
        ? {
            tool: 'restore_source',
            targetMode: srcLifecycle.targetMode,
            sourceId: srcLifecycle.targetMode === 'id' ? srcLifecycle.targetValue : null,
            query: srcLifecycle.targetMode === 'title' ? srcLifecycle.targetValue : null,
            targetCandidates: targetCandidates.length > 0 ? targetCandidates : null,
            resolvedSourceId: resolvedTargetSourceId,
          }
        : null,
    signal,
    callbacks: {
      onStepProgress: safeEmitProgress,
      onStatePatch: emitStatePatch,
      onPageUpdate: (pu) => emitPageUpdate(safePageUpdate(pu)!),
      onTokenDelta: (d) => streamSanitizer.push(d),
    },
  });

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

  const stage04 = turnWritePolicy.readOnly ? null : detectStage04SynthesisIntent(prompt, stage, initialWorkspace.latestArtifact);
  const isAdj = turnWritePolicy.readOnly ? false : detectStage03GovernanceAdjudicationIntent(prompt, stage);

  const ZH_MUTATION_CLAIM_RE =
    /(?:已删除|已经删除|删掉了|已清理|已移除|已恢复|已撤销删除|已完成删除|全部删除|已移至回收站|已移入回收站|已放入回收站|已软删|已软删除|已经?(?:将|把)[^\n。！？]{1,80}?(?:移至回收站|移入回收站|放入回收站|软删除|软删|删除|删掉|移除|清理|恢复))/g;
  const ZH_NEGATION_PREFIX_RE = /(?:未|没有|并未|不会|无法|不能|尚未|还未|不曾|勿|别|不要|不是|并非|无需)\s*$/;
  const EN_MUTATION_CLAIM_RE =
    /\b(?:deleted\s+all|have\s+deleted|has\s+been\s+deleted|successfully\s+deleted|removed\s+all|cleaned\s+up|restored\s+the|have\s+restored|has\s+been\s+restored|soft[-\s]deleted)\b|\bmoved\b[^\n.!?]{0,80}?\bto\s+(?:the\s+)?trash\b|\b(?:deleted|removed|trashed|restored)\s+(?:SRC-[A-Za-z0-9_-]+|the\s+source|source\s+\S+|"[^"\n]+")/gi;
  const EN_NEGATION_PREFIX_RE =
    /(?:\bnot|\bno|\bnothing(?:\s+(?:was|has\s+been|is))?|\bnone(?:\s+(?:were|was|have\s+been))?|\bzero|\b0(?:\s+sources?)?(?:\s+were)?|\bhaven['\u2019]?t|\bhasn['\u2019]?t|\bdidn['\u2019]?t|\bwasn['\u2019]?t|\bweren['\u2019]?t|\bcannot|\bcan['\u2019]?t|\bunable\s+to|\bfailed\s+to|\bnever|\bwithout)(?:\s+(?:been|be|was|were|have|has|any|sources?))*\s*$/i;
  const sliceSentencePrefix = (text: string, idx: number, maxLen: number): string => {
    const raw = text.slice(Math.max(0, idx - maxLen), idx);
    const lastBoundary = Math.max(
      raw.lastIndexOf('.'),
      raw.lastIndexOf('!'),
      raw.lastIndexOf('?'),
      raw.lastIndexOf('。'),
      raw.lastIndexOf('！'),
      raw.lastIndexOf('？'),
      raw.lastIndexOf('\n'),
    );
    return lastBoundary >= 0 ? raw.slice(lastBoundary + 1) : raw;
  };
  const claimsUnnegatedMutation = (text: string): boolean => {
    if (/^(?:completed|done|已完成|操作完成)[.!。！]*$/i.test(text.trim())) return true;
    for (const m of text.matchAll(ZH_MUTATION_CLAIM_RE)) {
      if (!ZH_NEGATION_PREFIX_RE.test(sliceSentencePrefix(text, m.index ?? 0, 16))) return true;
    }
    for (const m of text.matchAll(EN_MUTATION_CLAIM_RE)) {
      if (!EN_NEGATION_PREFIX_RE.test(sliceSentencePrefix(text, m.index ?? 0, 32))) return true;
    }
    return false;
  };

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
      if (srcLifecycle.hasCustomRetention) {
        const msg = isZh
          ? '你指定了自定义保留规则（未执行任何删除）。请明确指定要移至回收站的资料 ID，再重新发送指令。'
          : 'You requested a custom retention rule, so no sources were deleted. Please specify the exact source ID(s) to move to trash.';
        return buildOutcome(msg, activeKind, dispatcher.state.executedTools.length);
      }
      const res = await softDeleteConfirmedDuplicateSourcesInDb(db, blobStorage, projectId);
      const formatSuspected = () =>
        res.suspectedGroups.map((g, i) => {
          const members = g.sources.map((s) => (isZh ? `「${s.title}」（${s.id}）` : `"${s.title}" (${s.id})`)).join(' / ');
          return isZh ? `- 疑似第 ${i + 1} 组：${members}` : `- Suspected group ${i + 1}: ${members}`;
        });
      if (res.deleted.length === 0 && res.suspectedGroups.length > 0) {
        const msg = [
          isZh
            ? `仅检测到 ${res.suspectedGroups.length} 组疑似重复资料（标题与文件名相同，但缺少可靠原件哈希），为避免误删，已跳过自动批量删除（删除 0 份资料）：`
            : `Only ${res.suspectedGroups.length} suspected duplicate group(s) were found (same title/filename without verified original file SHA-256 hash). No sources were deleted (0 deletions):`,
          ...formatSuspected(),
          isZh ? '如需删除其中某份，请明确指定其资料 ID。' : 'To remove a specific copy, please confirm with its exact source ID.',
        ].join('\n');
        return buildOutcome(msg, activeKind, dispatcher.state.executedTools.length);
      }
      if (res.deleted.length === 0) {
        const msg = isZh ? '未发现重复资料，未执行删除。' : 'No duplicate active sources were found. No changes were made.';
        return buildOutcome(msg, activeKind, dispatcher.state.executedTools.length);
      }
      const lines: string[] = [];
      let totalSlices = 0;
      let totalNodes = 0;
      let totalEdges = 0;
      for (const entry of res.deleted) {
        totalSlices += entry.sliceCount;
        totalNodes += entry.orphanNodeCount;
        totalEdges += entry.orphanEdgeCount;
        dispatcher.state.collectedActions.push({
          id: `act-restore-source-${entry.sourceId}`,
          label: isZh ? `撤销删除「${entry.title}」` : `Undo delete "${entry.title}"`,
          actionType: 'restore_source',
          payload: `${entry.sourceId}::${entry.deletedAt}`,
        });
        lines.push(
          isZh
            ? `- 已移除副本「${entry.title}」（${entry.sourceId}，保留「${entry.keptTitle}」）：隐藏 ${entry.sliceCount} 条摘录、${entry.orphanNodeCount} 个孤立节点、${entry.orphanEdgeCount} 条孤立关系`
            : `- Trashed duplicate "${entry.title}" (${entry.sourceId}, kept "${entry.keptTitle}"): hid ${entry.sliceCount} excerpt(s), ${entry.orphanNodeCount} orphan node(s), ${entry.orphanEdgeCount} orphan edge(s)`,
        );
      }
      const summary = isZh
        ? `已清理 ${res.deleted.length} 份已确认重复资料（移至回收站，可随时撤销），隐藏 ${totalSlices} 条摘录、${totalNodes} 个节点和 ${totalEdges} 条关系。`
        : `Moved ${res.deleted.length} confirmed duplicate source(s) to trash (recoverable); hid ${totalSlices} excerpt(s), ${totalNodes} node(s), and ${totalEdges} edge(s).`;
      const pageUpdate = safePageUpdate({ stage: 'sources', summary })!;
      dispatcher.state.latestWorkspace = res.workspace;
      dispatcher.state.latestPageUpdate = pageUpdate;
      emitStatePatch(res.workspace);
      emitPageUpdate(pageUpdate);
      if (res.suspectedGroups.length > 0) {
        lines.push(
          '',
          isZh
            ? `另有 ${res.suspectedGroups.length} 组疑似重复（无原件哈希）已跳过，未自动删除：`
            : `Skipped ${res.suspectedGroups.length} suspected duplicate group(s) (no verified original hash):`,
          ...formatSuspected(),
        );
      }
      return buildOutcome([summary, '', ...lines].join('\n'), activeKind, dispatcher.state.executedTools.length + 1);
    }
    if (srcLifecycle?.kind === 'delete_source') {
      const effectiveCandidate =
        matchedCandidate ??
        (srcLifecycle.targetMode && srcLifecycle.targetValue
          ? { targetMode: srcLifecycle.targetMode, targetValue: srcLifecycle.targetValue }
          : null);
      const toolRes = await dispatcher.executeTool('delete_source', {
        targetMode: effectiveCandidate?.targetMode ?? null,
        sourceId: effectiveCandidate?.targetMode === 'id' ? effectiveCandidate.targetValue : null,
        query: effectiveCandidate?.targetMode === 'title' ? effectiveCandidate.targetValue : null,
      });
      const text = toolRes.ok
        ? (typeof toolRes.result.replyText === 'string' ? toolRes.result.replyText : String(toolRes.result.summary ?? ''))
        : (typeof toolRes.error === 'string' ? toolRes.error : String(toolRes.result.error ?? 'Could not delete source.'));
      return buildOutcome(text, activeKind, dispatcher.state.executedTools.length);
    }
    if (srcLifecycle?.kind === 'restore_source') {
      const prior = dispatcher.getCommittedWrite('restore_source');
      if (prior) {
        const text = typeof prior.outcome.result.replyText === 'string'
          ? prior.outcome.result.replyText
          : String(prior.outcome.result.summary ?? '');
        return buildOutcome(text, activeKind, dispatcher.state.executedTools.length);
      }
      const effectiveCandidate =
        matchedCandidate ??
        (srcLifecycle.targetMode && srcLifecycle.targetValue
          ? { targetMode: srcLifecycle.targetMode, targetValue: srcLifecycle.targetValue }
          : null);
      const toolRes = await dispatcher.executeTool('restore_source', {
        targetMode: effectiveCandidate?.targetMode ?? null,
        sourceId: effectiveCandidate?.targetMode === 'id' ? effectiveCandidate.targetValue : null,
        query: effectiveCandidate?.targetMode === 'title' ? effectiveCandidate.targetValue : null,
      });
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

  // Deterministic Stage 01 clarifications run before starting MCP bridge or calling the LLM.
  if (blockedDeleteGuard) {
    const text = blockedDeleteGuard.kind === 'qualified_duplicate_delete'
      ? (isZh
        ? '自动去重不支持自定义保留或附加限定条件，未执行任何删除。如需自动清理已确认的重复资料（每组保留最早一份），请直接发送「删除重复资料」；如需删除特定某份，请单独指定该资料 ID（如「删除 SRC-02」）。'
        : 'Automatic duplicate cleanup does not support custom retention rules or extra scope qualifiers, so no changes were made. Send "delete duplicate sources" to keep the earliest confirmed copy per group, or specify a single source ID directly (e.g. "delete SRC-02").')
      : blockedDeleteGuard.kind === 'unmatched_restore'
        ? (isZh
          ? '当前仅支持整份资料恢复，不支持局部对象、多个目标或附加限定后缀，未执行任何恢复。请使用标准恢复指令，如「撤销删除」「恢复 SRC-01」「恢复《完整标题》」。'
          : 'Only whole-source restore is supported. Partial objects, multiple targets, and extra suffixes are not supported, so no changes were made. Use a standard restore command such as "undo delete", "restore source SRC-01", or "restore \"Exact Title\"".')
        : (isZh
          ? '当前仅支持整份资料软删除（移至回收站），不支持删除局部对象、多个目标或附加限定后缀，未执行任何删除。请使用标准整份指令，如「删除 SRC-01」「删除《完整标题》」「把《完整标题》这份资料删掉」。'
          : 'Only whole-source soft deletion (moving an entire source to Trash) is supported. Partial objects, multiple targets, and extra suffixes are not supported, so no changes were made. Use a whole-source command such as "delete source SRC-01" or "delete \"Exact Title\"".');
    return buildOutcome(text, activeKind, 0);
  }

  if (ambiguousSourceReply) {
    streamSanitizer.flush();
    return buildOutcome(ambiguousSourceReply, activeKind, 0);
  }

  // Only the locked, hash-verified batch operation may choose duplicate victims.
  if (srcLifecycle?.kind === 'delete_duplicates' && !turnWritePolicy.readOnly) {
    signal?.throwIfAborted();
    const result = await runDirectFallback();
    if (result) return result;
  }

  if (srcLifecycle?.kind === 'delete_source' && (!srcLifecycle.targetMode || !srcLifecycle.targetValue) && !turnWritePolicy.readOnly) {
    signal?.throwIfAborted();
    const activeSources = await db
      .select({ id: schema.sources.id, title: schema.sources.title, filename: schema.sources.filename })
      .from(schema.sources)
      .where(and(eq(schema.sources.projectId, projectId), eq(schema.sources.isStagedPreset, false), isNull(schema.sources.deletedAt)))
      .orderBy(asc(schema.sources.sortOrder), asc(schema.sources.createdAt));
    const list = activeSources
      .slice(0, 8)
      .map((s) => (isZh ? `- 「${s.title}」（${s.id}，${s.filename}）` : `- "${s.title}" (${s.id}, ${s.filename})`))
      .join('\n');
    const text = activeSources.length === 0
      ? (isZh ? '当前课题暂无可删除的活跃资料。' : 'There are no active sources to delete in this project.')
      : (isZh
        ? `请明确指定要移至回收站的资料 ID 或完整标题（未执行任何删除）：\n${list}`
        : `Please specify the exact source ID or title to move to trash (no changes made):\n${list}`);
    return buildOutcome(text, activeKind, 0);
  }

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
        onTextDelta: (delta) => { if (!srcLifecycle) streamSanitizer.push(delta); },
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
      srcLifecycle?.kind === 'delete_source' && (!srcLifecycle.targetMode || !srcLifecycle.targetValue) && Boolean(dispatchRes.replyText.trim());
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
    if (rawReply && !dispatcher.hasCommittedWrite() && claimsUnnegatedMutation(rawReply)) {
      rawReply = isZh
        ? '本轮未执行任何写入工具，工作区未发生任何改动（0 份资料被删除或恢复）。请指定明确的资料 ID 或完整标题，或重试该操作。'
        : 'No write tool was executed and 0 workspace changes were made (no sources were deleted or restored). Please specify the exact source ID or full title, or retry the request.';
    }
    return buildOutcome(rawReply, dispatchRes.providerKind, totalToolCalls);
  } finally {
    streamSanitizer.flush();
    await mcpBridge?.close().catch(() => undefined);
  }
}

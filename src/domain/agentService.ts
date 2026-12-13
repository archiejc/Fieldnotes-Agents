import { case04TemplateId } from './case04Ids';
import {
  STAGED_PRESET_SOURCES,
  type AgentActionChip,
  type ArtifactSection,
  type DataSlice,
  type DeliverableKind,
  type EdgeNature,
  type EntityColorKey,
  type EntityMention,
  type EvidenceGapAction,
  type GeneratedArtifact,
  type OntologyEntityType,
  type OntologyLensId,
  type OntologyRelationType,
  type ProjectSource,
  type SliceFocusThemeId,
  type SourceModality,
  type StageId,
  type TrustTier,
  type VerificationStatus,
} from './data';

export type { ArtifactSection, EvidenceGapAction, GeneratedArtifact };

export interface CanonicalGraphNode {
  id: string;
  name: string;
  entityTypeId: string;
  entityTypeName: string;
  color: EntityColorKey;
  modalities: SourceModality[];
  sourceIds: string[];
  sliceIds: string[];
  verifiedCount: number;
  suggestedCount: number;
  mentions: EntityMention[];
  layoutX?: number;
  layoutY?: number;
  aliases?: string[];
}

export interface DerivedGraphEdge {
  id: string;
  relationTypeId: string;
  relationName: string;
  relationLabel: string;
  fromNodeId: string;
  toNodeId: string;
  fromName: string;
  toName: string;
  sourceIds: string[];
  sliceIds: string[];
  evidenceNote: string;
  confidence: number;
  status: VerificationStatus;
  trustTier: TrustTier;
  edgeNature?: EdgeNature;
  judgmentReason?: string;
}

export interface DerivedKnowledgeGraph {
  nodes: CanonicalGraphNode[];
  edges: DerivedGraphEdge[];
}

export interface StageNudge {
  id: string;
  stage: StageId;
  tone: 'info' | 'attention' | 'settled';
  summary: string;
  primaryAction?: AgentActionChip;
  secondaryAction?: AgentActionChip;
}

export interface SynthesisContext {
  kind: DeliverableKind;
  customPrompt?: string;
  schemaVersion: number;
  entityTypes: ReadonlyArray<OntologyEntityType>;
  sources: ReadonlyArray<ProjectSource>;
  verifiedGraph: DerivedKnowledgeGraph;
  pendingLeads: ReadonlyArray<DerivedGraphEdge>;
}

export interface NudgeContext {
  stage: StageId;
  ontologyColdStart: boolean;
  activeLensName: string;
  slices: ReadonlyArray<DataSlice>;
  sources: ReadonlyArray<ProjectSource>;
  verifiedGraph: DerivedKnowledgeGraph;
  fullGraph: DerivedKnowledgeGraph;
}

export interface ChatContext {
  stage: StageId;
  prompt: string;
  schemaVersion: number;
  entityTypes: ReadonlyArray<OntologyEntityType>;
  relationTypes: ReadonlyArray<OntologyRelationType>;
  slices: ReadonlyArray<DataSlice>;
  sources: ReadonlyArray<ProjectSource>;
  verifiedGraph: DerivedKnowledgeGraph;
  pendingLeads: ReadonlyArray<DerivedGraphEdge>;
  seq: number;
}

/**
 * Clean agent service boundary.
 * Backed by deterministic local synthesis for offline/instant fallback;
 * live execution routes through the server-side Sidekick orchestrator.
 */
export interface FieldnotesAgentService {
  extractSliceSignals(
    title: string,
    rawContent: string,
  ): {
    signals: string[];
    themes: Array<Exclude<SliceFocusThemeId, 'all'>>;
    boundary: string;
  };
  computeStageNudge(ctx: NudgeContext): StageNudge | null;
  synthesizeDeliverable(ctx: SynthesisContext): GeneratedArtifact;
  replyToInvestigator(ctx: ChatContext): {
    replyText: string;
    actions: AgentActionChip[];
  };
}

export function isVerifiedRelayCause(edge: DerivedGraphEdge): boolean {
  return (
    edge.fromNodeId === 'node-relay-r04' &&
    edge.toNodeId === 'node-blackout' &&
    edge.relationTypeId === 'RT-CAUSES' &&
    edge.status === 'verified' &&
    edge.edgeNature === 'observed' &&
    edge.sliceIds.length > 0
  );
}

function isContradictionEdge(edge: DerivedGraphEdge): boolean {
  return (
    edge.relationTypeId === 'RT-CONTRADICTS' ||
    edge.relationName.includes('CONTRADICT') ||
    edge.relationName.includes('INVALIDATE') ||
    edge.relationName.includes('矛盾') ||
    edge.relationName.includes('证伪')
  );
}

function buildEvidenceGaps(
  sources: ReadonlyArray<ProjectSource>,
  verifiedGraph: DerivedKnowledgeGraph,
  pendingLeads: ReadonlyArray<DerivedGraphEdge>,
): EvidenceGapAction[] {
  const gaps: EvidenceGapAction[] = [];
  const existingSourceIds = new Set(sources.map((s) => case04TemplateId(s.id)));

  if (pendingLeads.length > 0) {
    gaps.push({
      id: 'gap-pending-leads',
      label: `复核 ${pendingLeads.length} 条待查线索`,
      detail: '尚未核验的假设关联不会直接计入正式结论。',
      actionType: 'review_lead',
      payload: pendingLeads[0].id,
    });
  }

  const relayPreset = STAGED_PRESET_SOURCES.find((p) => p.presetId === 'PRESET-IMG-RELAY');
  if (relayPreset && !existingSourceIds.has(relayPreset.source.id)) {
    gaps.push({
      id: 'gap-relay-photo',
      label: 'R-04 继电箱巡检照片',
      detail: '确认 R-04 箱内 3 号光控接触器是否氧化烧蚀。',
      actionType: 'ingest_preset',
      payload: relayPreset.presetId,
    });
  }

  const sensorPreset = STAGED_PRESET_SOURCES.find((p) => p.presetId === 'PRESET-PDF-SENSOR');
  if (sensorPreset && !existingSourceIds.has(sensorPreset.source.id)) {
    gaps.push({
      id: 'gap-footfall-sensor',
      label: '夜间红外客流统计 PDF',
      detail: '补充 21:00 后东巷与南街的街区尺度客流对比。',
      actionType: 'ingest_preset',
      payload: sensorPreset.presetId,
    });
  }

  if (verifiedGraph.nodes.length > 0) {
    gaps.push({
      id: 'gap-custom-source',
      label: '导入新田野笔记',
      detail: '向阶段 01 补充新的现场观测或访谈记录。',
      actionType: 'open_add_source',
      payload: 'modal',
    });
  }

  return gaps;
}

export const simulatedAgentService: FieldnotesAgentService = {
  extractSliceSignals(title, rawContent) {
    const combined = `${title} ${rawContent}`;
    const signals: string[] = [];

    if (/lamp\s*#?0?7|pole\s*#?0?7|light|路灯|7\s*号灯/i.test(combined)) signals.push('#07 号路灯');
    if (/east\s+alley|东巷/i.test(combined)) signals.push('东巷路口');
    if (/r-04|relay|继电/i.test(combined)) signals.push('R-04 继电箱');
    if (/south\s+street|南街/i.test(combined)) signals.push('南街');
    if (/wo-612|work\s+order|ticket|工单/i.test(combined)) signals.push('工单 #WO-612');
    if (/dark|unlit|blackout|outage|熄灯|未亮|漆黑/i.test(combined)) signals.push('修后夜间未亮');
    if (/lin|resident|commuter|pedestrian|居民|林女士|行人/i.test(combined)) signals.push('居民林女士');

    if (signals.length === 0) {
      const cleanTag = title.trim().slice(0, 28) || '田野观测记录';
      signals.push(cleanTag);
    }

    const themes: Array<Exclude<SliceFocusThemeId, 'all'>> = [];
    if (/dark|unlit|wo-612|contradict|outage|矛盾|熄灯|未亮|工单/i.test(combined)) themes.push('contradiction');
    if (/street|walk|detour|pedestrian|route|footfall|绕行|行人|南街|客流/i.test(combined)) themes.push('mobility');
    if (/lamp|07|relay|fuse|power|driver|contactor|路灯|继电|电源|触点|硬件/i.test(combined)) themes.push('hardware');
    if (themes.length === 0) themes.push('hardware');

    return {
      signals,
      themes,
      boundary: '仅代表单点现场观察，跨素材交叉印证待补充。',
    };
  },

  computeStageNudge(ctx) {
    const focusedSlices = ctx.slices.filter((sl) => sl.focused);
    const pendingLeads = ctx.fullGraph.edges.filter((e) => e.status === 'suggested');
    const contradictionSlices = ctx.slices.filter((sl) => sl.themes.includes('contradiction'));
    const allContradictionOnlyFocused =
      contradictionSlices.length > 0 &&
      ctx.slices.every((sl) => sl.focused === sl.themes.includes('contradiction'));

    if (ctx.stage === 'sources') {
      if (focusedSlices.length === 0) {
        return {
          id: 'nudge-sources-empty',
          stage: 'sources',
          tone: 'attention',
          summary: '当前范围尚未选中任何切片。',
          primaryAction: {
            id: 'nudge-act-all',
            label: `恢复全部 (${ctx.slices.length})`,
            actionType: 'focus_theme',
            payload: 'all',
          },
        };
      }

      if (!allContradictionOnlyFocused && contradictionSlices.length > 0) {
        return {
          id: 'nudge-sources-tension',
          stage: 'sources',
          tone: 'attention',
          summary: `跨 4 种模态共有 ${contradictionSlices.length} 条切片与工单 #WO-612 存在矛盾。`,
          primaryAction: {
            id: 'nudge-act-focus-tension',
            label: `聚焦 ${contradictionSlices.length} 条矛盾切片`,
            actionType: 'focus_theme',
            payload: 'contradiction',
          },
          secondaryAction: {
            id: 'nudge-act-goto-studio',
            label: '查看知识图谱 →',
            actionType: 'goto_stage',
            payload: 'studio',
          },
        };
      }

      return {
        id: 'nudge-sources-scoped',
        stage: 'sources',
        tone: 'settled',
        summary: `已聚焦 ${focusedSlices.length} 条证据切片。`,
        primaryAction: {
          id: 'nudge-act-next-onto',
          label: '本体框架',
          actionType: 'goto_stage',
          payload: 'ontology',
        },
        secondaryAction: {
          id: 'nudge-act-jump-studio',
          label: '知识图谱 →',
          actionType: 'goto_stage',
          payload: 'studio',
        },
      };
    }

    if (ctx.stage === 'ontology') {
      if (ctx.ontologyColdStart) {
        return {
          id: 'nudge-onto-cold',
          stage: 'ontology',
          tone: 'attention',
          summary: `本体为空 · ${focusedSlices.length} 条已聚焦切片等待归纳。`,
          primaryAction: {
            id: 'nudge-act-balanced',
            label: '应用社会技术视角',
            actionType: 'apply_lens',
            payload: 'balanced',
          },
        };
      }

      return {
        id: 'nudge-onto-mapped',
        stage: 'ontology',
        tone: 'info',
        summary: `当前透镜下已映射 ${ctx.fullGraph.nodes.length} 个实体与 ${ctx.fullGraph.edges.length} 条关联。`,
        primaryAction: {
          id: 'nudge-act-open-studio',
          label: '进入知识图谱 →',
          actionType: 'goto_stage',
          payload: 'studio',
        },
      };
    }

    if (ctx.stage === 'synthesis') {
      return {
        id: 'nudge-synthesis-ready',
        stage: 'synthesis',
        tone: 'settled',
        summary: `当前综合成果基于 ${ctx.verifiedGraph.nodes.length} 个实体与 ${ctx.fullGraph.edges.length} 条关联溯源。`,
        primaryAction: {
          id: 'nudge-act-draft-framework',
          label: '更新研究框架',
          actionType: 'generate_artifact',
          payload: 'framework',
        },
        secondaryAction: {
          id: 'nudge-act-back-graph',
          label: '回到知识图谱 →',
          actionType: 'goto_stage',
          payload: 'studio',
        },
      };
    }

    // stage === 'studio'
    if (pendingLeads.length > 0) {
      return {
        id: 'nudge-studio-leads',
        stage: 'studio',
        tone: 'attention',
        summary: `当前图谱中有 ${pendingLeads.length} 条高价值待查张力或假设关联。`,
        primaryAction: {
          id: 'nudge-act-approve-all',
          label: `确认全部 (${pendingLeads.length})`,
          actionType: 'approve_lead',
          payload: 'all',
        },
      };
    }

    const missingPreset = STAGED_PRESET_SOURCES.find(
      (p) => !ctx.sources.some((s) => case04TemplateId(s.id) === p.source.id),
    );
    return {
      id: 'nudge-studio-settled',
      stage: 'studio',
      tone: 'settled',
      summary: `图谱已收口 · 共 ${ctx.verifiedGraph.nodes.length} 个实体与 ${ctx.verifiedGraph.edges.length} 条已核验关联。`,
      primaryAction: missingPreset
        ? {
            id: 'nudge-act-add-next',
            label: `+ ${missingPreset.source.modality === 'image' ? 'R-04 巡检照片' : '夜间客流 PDF'}`,
            actionType: 'open_add_source',
            payload: missingPreset.presetId,
          }
        : undefined,
    };
  },

  synthesizeDeliverable(ctx) {
    const {
      kind,
      customPrompt,
      schemaVersion,
      entityTypes,
      sources,
      verifiedGraph,
      pendingLeads,
    } = ctx;
    const nodes = verifiedGraph.nodes;
    const edges = verifiedGraph.edges;
    const evidenceGaps = buildEvidenceGaps(sources, verifiedGraph, pendingLeads);

    const hasContradictionVerified = edges.some((e) => e.status === 'verified' && isContradictionEdge(e));
    const hasRelayCauseVerified = edges.some(isVerifiedRelayCause);
    const hasFootfallSource = sources.some((s) => case04TemplateId(s.id) === 'SRC-07' && s.included);
    const logId = sources.find((s) => case04TemplateId(s.id) === 'SRC-01')?.id ?? 'SRC-01';
    const multiModalNodes = nodes.filter((n) => n.modalities.length >= 2);

    const buildTimelineSections = (): ArtifactSection[] => [
      {
        heading: '6 月 12 日 · 日间维修结单',
        takeaway: '工单 #WO-612 于 14:20 更换驱动电源后结单，未开展夜间复检。',
        body: `市政维修日志（${logId}）记录工单 #WO-612 于 14:20 更换东巷路口 #07 号路灯内部驱动电源，仅通过日间测试台导通检查即标记结单。`,
        citedNodeIds: ['node-wo-612', 'node-lamp-07'].filter((id) =>
          nodes.some((n) => n.id === id),
        ),
        citedEdgeIds: edges.filter((e) => e.id === 'REL-02' || e.id === 'REL-01').map((e) => e.id),
      },
      {
        heading: '6 月 16–18 日 · 夜间持续熄灯',
        takeaway: hasContradictionVerified
          ? '实测证实修后依然漆黑，夜间行人普遍改道南街。'
          : '夜间绕行基线已确认；6 月 18 日核心矛盾仍在图谱中待确认。',
        body: hasContradictionVerified
          ? '居民林女士访谈（6 月 16 日）与现场夜间巡检录音/实拍（6 月 18 日 22:15–22:17）交叉证实 #07 号路灯修后仍未点亮，直接反驳工单 #WO-612，并迫使晚间行人外溢至南街。'
          : '已核验基线记录了居民林女士在 21:00 后避开东巷路口、改走南街商业路段的通行轨迹；请进一步复核图谱上的虚线矛盾关联以锁定 6 月 18 日冲突。',
        citedNodeIds: ['node-lin', 'node-east-alley', 'node-south-street', 'node-blackout'].filter(
          (id) => nodes.some((n) => n.id === id),
        ),
        citedEdgeIds: edges
          .filter((e) => ['REL-03', 'REL-04', 'REL-05'].includes(e.id))
          .map((e) => e.id),
      },
      {
        heading: '故障排查指向',
        takeaway: hasRelayCauseVerified
          ? '已核验 R-04 壁挂继电箱为夜间无法吸合的上游故障源。'
          : 'R-04 上游致因链目前仍为待核验假设。',
        body: hasRelayCauseVerified
          ? 'R-04 壁挂继电箱已被确认为触发夜间熄灯的上游切换故障点，整改重心应从反复更换灯杆电源转向更换光控接触器。'
          : '将熄灯根因归结至 R-04 壁挂继电箱目前仍以虚线假设呈现，建议结合开箱巡检照片进一步确认。',
        citedNodeIds: ['node-relay-r04', 'node-blackout'].filter((id) =>
          nodes.some((n) => n.id === id),
        ),
        citedEdgeIds: edges.filter((e) => e.id === 'REL-06' || e.id === 'REL-07').map((e) => e.id),
      },
    ];

    if (kind === 'timeline') {
      return {
        kind: 'timeline',
        ...(customPrompt?.trim() ? { customPrompt: customPrompt.trim() } : {}),
        title: '已核验证据时间线',
        subtitle: `${nodes.length} 个实体 · ${edges.length} 条关联 · v${schemaVersion}`,
        generatedAtVersion: schemaVersion,
        groundedNodeCount: nodes.length,
        groundedEdgeCount: edges.length,
        evidenceGaps,
        sections: buildTimelineSections(),
      };
    }

    if (kind === 'custom' && customPrompt?.trim()) {
      const cleanPrompt = customPrompt.trim();
      const lower = cleanPrompt.toLowerCase();
      const isTimeline = /timeline|chrono|sequence|date|时间线|时间轴/i.test(lower);
      const isMemo = /memo|email|mayor|city|stakeholder|letter|briefing|备忘录|汇报|干系人|邮件/i.test(lower);

      return {
        kind: 'custom',
        customPrompt: cleanPrompt,
        title: isTimeline
          ? '已核验证据时间线'
          : isMemo
          ? '干系人升级汇报备忘录'
          : `定制简报 · ${cleanPrompt.slice(0, 36)}${cleanPrompt.length > 36 ? '…' : ''}`,
        subtitle: `${nodes.length} 个实体 · ${edges.length} 条关联 · v${schemaVersion}`,
        generatedAtVersion: schemaVersion,
        groundedNodeCount: nodes.length,
        groundedEdgeCount: edges.length,
        evidenceGaps,
        sections: isTimeline
          ? buildTimelineSections()
          : [
              {
                heading: '1. 已核验核心发现',
                takeaway: `基于 ${edges.length} 条图谱关联${hasFootfallSource ? ' · 东巷客流 -62% / 南街 +48%' : ''}。`,
                body:
                  edges.length > 0
                    ? `围绕“${cleanPrompt}”，严格依据图谱已核验三元组得出：${edges
                        .slice(0, 4)
                        .map((e) => `${e.fromName} ${e.relationLabel} ${e.toName}`)
                        .join('；')}。${hasFootfallSource ? ' 红外客流计数同时证实 21:00 后东巷客流下降 62%、南街外溢上升 48%。' : ''}`
                    : '当前图谱暂无已激活的核验关联，请先在阶段 01/02 调整切片范围与本体框架。',
                citedNodeIds: nodes.slice(0, 4).map((n) => n.id),
                citedEdgeIds: edges.slice(0, 4).map((e) => e.id),
              },
              {
                heading: '2. 证据边界说明',
                takeaway: hasContradictionVerified
                  ? '工单 #WO-612 矛盾已核验，可直接对外引用。'
                  : '未核验的虚线线索已自动排除出正式结论。',
                body: hasContradictionVerified
                  ? '行政结单与夜间实测之间的核心矛盾（工单 #WO-612 与修后夜间未亮）已获核验，可作为正式汇报依据。'
                  : '以上仅引用常规基线关联；图谱中尚待确认的虚线线索（如 #WO-612 矛盾或 R-04 致因）暂未纳入正式断言，以防止过度推断。',
                citedNodeIds: ['node-wo-612', 'node-blackout'].filter((id) =>
                  nodes.some((n) => n.id === id),
                ),
                citedEdgeIds: edges.filter((e) => e.id === 'REL-05' || e.id === 'REL-06').map((e) => e.id),
              },
              {
                heading: '3. 下一步行动建议',
                takeaway: hasRelayCauseVerified
                  ? '更换 R-04 光控接触器并增设夜间验收签核。'
                  : '复核虚线线索或补充 R-04 开箱巡检照片。',
                body: hasRelayCauseVerified
                  ? '建议向电气运维班组派发专项整改单，检修 R-04 壁挂继电箱内的光控接触器，并规定此后工单结单前须附带日落后照度复测记录。'
                  : '建议先在图谱中查看剩余虚线线索，或导入日间 R-04 继电箱开箱巡检照片以闭合故障因果链。',
                citedNodeIds: ['node-relay-r04', 'node-lamp-07'].filter((id) =>
                  nodes.some((n) => n.id === id),
                ),
                citedEdgeIds: edges.filter((e) => e.id === 'REL-06' || e.id === 'REL-07').map((e) => e.id),
              },
            ],
      };
    }

    if (kind === 'framework') {
      return {
        kind: 'framework',
        title: '夜间出行与照明治理研究框架',
        subtitle: `${nodes.length} 个实体 · ${edges.length} 条关联 · v${schemaVersion}`,
        generatedAtVersion: schemaVersion,
        groundedNodeCount: nodes.length,
        groundedEdgeCount: edges.length,
        evidenceGaps,
        sections: [
          {
            heading: '1. 核心分析维度',
            takeaway: `${entityTypes.length} 个本体维度 · ${multiModalNodes.length} 个跨模态锚点实体。`,
            body:
              entityTypes.length > 0
                ? `当前本体框架确立了 ${entityTypes.length} 个结构维度（${entityTypes
                    .map((e) => e.name)
                    .join('、')}）。跨模态实体对齐在文档、录音与影像之间锁定了 ${
                    multiModalNodes.length
                  } 个共享核心节点（${multiModalNodes.map((n) => n.name).join('、') || '#07 号路灯'}）。`
                : '当前尚未定义本体实体类型，请在阶段 02 归纳或选择研究透镜。',
            citedNodeIds: nodes.slice(0, 3).map((n) => n.id),
            citedEdgeIds: edges.slice(0, 2).map((e) => e.id),
          },
          {
            heading: '2. 行为与运维脱节机制',
            takeaway: hasContradictionVerified
              ? '日间结单 ≠ 夜间安全 → 推动行人持续绕行南街。'
              : '南街绕行规律已确认 · #WO-612 矛盾待进一步锁定。',
            body: hasContradictionVerified
              ? '图谱三元组揭示了“行政结单与夜间真实体验脱节”的结构性缺口：工单 #WO-612 在日间更换灯杆电源却未验证黄昏光控回路，导致居民夜间安全感未恢复，人流持续向南街商铺溢光带外溢。'
              : '当前基线关联证实夜间行人持续避开东巷路口转向南街，同时记录了 #07 号路灯的维修台账；6 月 18 日巡检录音与 #WO-612 之间的矛盾线索尚待在图谱中进一步核验。',
            citedNodeIds: ['node-lin', 'node-east-alley', 'node-south-street'].filter((id) =>
              nodes.some((n) => n.id === id),
            ),
            citedEdgeIds: edges
              .filter((e) => ['REL-02', 'REL-03', 'REL-04', 'REL-05'].includes(e.id))
              .map((e) => e.id),
          },
          {
            heading: '3. 后续田野抽样方案',
            takeaway: hasRelayCauseVerified
              ? '将 21:00 后照度复测与 R 系列继电箱吸合检查绑定。'
              : '补充 R-04 开箱巡检照片以验证光控接触器故障。',
            body: hasRelayCauseVerified
              ? '由于 R-04 壁挂继电箱已核验为夜间熄灯的上游故障点，后续田野抽样应将 21:00 后路面照度实测与全片区 R 系列继电箱光控触点检测结合执行。'
              : '建议复核图谱中关于 R-04 壁挂继电箱的虚线因果线索，或导入日间开箱巡检照片以补全技术归因。',
            citedNodeIds: nodes
              .filter((n) => n.id === 'node-lamp-07' || n.id === 'node-relay-r04')
              .map((n) => n.id),
            citedEdgeIds: edges
              .filter((e) => e.id === 'REL-01' || e.id === 'REL-06' || e.id === 'REL-07')
              .map((e) => e.id),
          },
        ],
      };
    }

    if (kind === 'design') {
      return {
        kind: 'design',
        title: '照明运维与街区改造设计简报',
        subtitle: `${edges.length} 条关联 · v${schemaVersion}`,
        generatedAtVersion: schemaVersion,
        groundedNodeCount: nodes.length,
        groundedEdgeCount: edges.length,
        evidenceGaps,
        sections: [
          {
            heading: 'A · 夜间实测闭环验收',
            takeaway: hasContradictionVerified
              ? '工单结单前强制要求日落后点亮与照度复核。'
              : '将 #WO-612 结单与夜间灯具点亮确认绑定。',
            body: hasContradictionVerified
              ? '将 #WO-612 这类仅依赖日间测试台导通即结单的流程，升级为须上传日落后照度遥测或居民扫码复核后方可关闭工单。'
              : '将市政工单（#WO-612）结单节点与 #07 号路灯夜间点亮确认挂钩，避免日间台架检测掩盖夜间光控失效。',
            citedNodeIds: ['node-wo-612', 'node-lamp-07'].filter((id) =>
              nodes.some((n) => n.id === id),
            ),
            citedEdgeIds: edges.filter((e) => e.id === 'REL-02' || e.id === 'REL-05').map((e) => e.id),
          },
          {
            heading: 'B · R-04 继电箱光控触点改造',
            takeaway: hasRelayCauseVerified
              ? '将 R-04 箱内机械触点升级为密封固态光控继电器。'
              : '在反复更换灯杆电源前优先排查 R-04 上游继电控制回路。',
            body: hasRelayCauseVerified
              ? '已核验 R-04 壁挂继电箱与夜间熄灯的因果关系，建议在东巷路口测试密封固态光控继电器。'
              : '建议优先检查东巷路口上游继电箱控制回路，而非反复更换 #07 号路灯杆内驱动电源。',
            citedNodeIds: ['node-lamp-07', 'node-east-alley', 'node-relay-r04'].filter((id) =>
              nodes.some((n) => n.id === id),
            ),
            citedEdgeIds: edges
              .filter((e) => e.id === 'REL-01' || e.id === 'REL-06' || e.id === 'REL-07')
              .map((e) => e.id),
          },
          {
            heading: 'C · 东巷至南街过渡段补光导视',
            takeaway: '在暗区转角增设低眩光人行道矮柱灯衔接南街。',
            body: '在东巷路口暗角与南街商铺溢光带之间增设辅助低眩光人行矮柱灯，消除夜间照度断层与视觉盲区。',
            citedNodeIds: ['node-east-alley', 'node-south-street'].filter((id) =>
              nodes.some((n) => n.id === id),
            ),
            citedEdgeIds: edges
              .filter((e) => e.id === 'REL-03' || e.id === 'REL-04' || e.id === 'REL-08')
              .map((e) => e.id),
          },
        ],
      };
    }

    return {
      kind: 'contradictions',
      title: '证据矛盾与调查盲区审计',
      subtitle: `${edges.length} 条关联 · v${schemaVersion}`,
      generatedAtVersion: schemaVersion,
      groundedNodeCount: nodes.length,
      groundedEdgeCount: edges.length,
      evidenceGaps,
      sections: [
        {
          heading: '01 · 6 月 12 日台账 vs. 夜间实地现状',
          takeaway: hasContradictionVerified
            ? '已确认冲突：6 月 16–18 日多模态实测直接反驳 #WO-612 结单记录。'
            : '待核验线索：请确认 REL-05 以在图谱中锁定 #WO-612 冲突。',
          body: hasContradictionVerified
            ? '图谱已确认冲突：工单 #WO-612 声称 6 月 12 日已修复 #07 号路灯，但 6 月 16 日访谈与 6 月 18 日巡检录音、夜间实拍均交叉证实修后夜间仍持续未亮。'
            : '待核验线索：工单 #WO-612 记录 6 月 12 日已修复 #07 号路灯，而 6 月 18 日现场录音报告修后夜间未亮；确认 REL-05 后即可将该冲突锁定进正式图谱。',
          citedNodeIds: ['node-wo-612', 'node-lamp-07', 'node-blackout'].filter((id) =>
            nodes.some((n) => n.id === id),
          ),
          citedEdgeIds: edges.filter((e) => e.id === 'REL-02' || e.id === 'REL-05').map((e) => e.id),
        },
        {
          heading: '02 · 待查线索与证据缺口',
          takeaway: `${pendingLeads.length} 条待核验线索 · ${hasFootfallSource ? '客流传感器数据已接入' : '仍缺街区尺度夜间客流统计'}。`,
          body: `${
            pendingLeads.length > 0
              ? `当前图谱仍有 ${pendingLeads.length} 条高价值待查线索等待进一步核验。`
              : '当前图谱中所有高价值待查线索均已完成研判。'
          }${
            hasFootfallSource
              ? ' 夜间红外客流统计 PDF 已提供街区尺度的量化佐证（东巷 -62% / 南街 +48%）。'
              : ' 居民林女士访谈记录了个体绕行经验，但街区尺度的整体人流变化仍需补充夜间红外客流统计 PDF。'
          }`,
          citedNodeIds: ['node-lin', 'node-east-alley'].filter((id) =>
            nodes.some((n) => n.id === id),
          ),
          citedEdgeIds: edges.filter((e) => e.id === 'REL-03' || e.id === 'REL-08').map((e) => e.id),
        },
      ],
    };
  },

  replyToInvestigator(ctx) {
    const { prompt, seq, entityTypes, pendingLeads, verifiedGraph } = ctx;
    const lower = prompt.toLowerCase();
    const sliceId = (id: string) => ctx.slices.find((s) => case04TemplateId(s.id) === id)?.id ?? id;

    if (
      lower.includes('focus') ||
      lower.includes('slice') ||
      lower.includes('tension') ||
      lower.includes('signal') ||
      /聚焦|切片|矛盾|张力|线索/.test(prompt)
    ) {
      return {
        replyText:
          '已定位到跨 PDF、访谈文本、巡检录音、照片与视频的核心矛盾切片，集中对比工单 #WO-612 结单与夜间持续熄灯。',
        actions: [
          {
            id: `ACT-${seq}-1`,
            label: '聚焦矛盾切片',
            actionType: 'focus_theme',
            payload: 'contradiction',
          },
          {
            id: `ACT-${seq}-2`,
            label: `查看录音异响 (${sliceId('SLC-06')})`,
            actionType: 'inspect_slice',
            payload: sliceId('SLC-06'),
          },
        ],
      };
    }

    if (
      lower.includes('ontology') ||
      lower.includes('schema') ||
      lower.includes('lens') ||
      lower.includes('angle') ||
      lower.includes('idea') ||
      lower.includes('start') ||
      /本体|透镜|视角|对比|框架/.test(prompt)
    ) {
      return {
        replyText:
          '你可以在三种分析视角间随时切换对比：社会技术综合视角（行为+运维全貌）、安全与感知视角（行人绕行与照度反差）、运维故障链视角（硬件与工单审计）。',
        actions: [
          {
            id: `ACT-${seq}-1`,
            label: '社会技术视角',
            actionType: 'apply_lens',
            payload: 'balanced' satisfies OntologyLensId,
          },
          {
            id: `ACT-${seq}-2`,
            label: '安全与感知',
            actionType: 'apply_lens',
            payload: 'safety' satisfies OntologyLensId,
          },
          {
            id: `ACT-${seq}-3`,
            label: '运维故障链',
            actionType: 'apply_lens',
            payload: 'audit' satisfies OntologyLensId,
          },
        ],
      };
    }

    if (
      lower.includes('contradict') ||
      lower.includes('mp3') ||
      lower.includes('why') ||
      lower.includes('dark') ||
      lower.includes('relay') ||
      lower.includes('r-04') ||
      /为什么|不亮|熄灯|继电|录音/.test(prompt)
    ) {
      return {
        replyText:
          `维修日志第 2 页脚注显示日间维修跳过了 R-04 夜间吸合测试（${sliceId('SLC-02')}），而巡检录音 00:15–00:29 录下了 R-04 每 10 秒空跳却未吸合的咔嗒声（${sliceId('SLC-06')}）。`,
        actions: [
          {
            id: `ACT-${seq}-1`,
            label: '在知识图谱查看',
            actionType: 'goto_stage',
            payload: 'studio',
          },
          {
            id: `ACT-${seq}-2`,
            label: '起草矛盾审计简报',
            actionType: 'generate_artifact',
            payload: 'contradictions',
          },
        ],
      };
    }

    if (
      lower.includes('missing') ||
      lower.includes('gap') ||
      lower.includes('blindspot') ||
      lower.includes('next') ||
      /缺口|盲区|缺少|下一步|补充/.test(prompt)
    ) {
      return {
        replyText:
          '目前最突出的两项证据缺口是：R-04 继电箱内部硬件开箱照片，以及街区尺度的夜间红外客流统计数据。',
        actions: [
          {
            id: `ACT-${seq}-1`,
            label: '+ R-04 继电箱巡检照片',
            actionType: 'open_add_source',
            payload: 'PRESET-IMG-RELAY',
          },
          {
            id: `ACT-${seq}-2`,
            label: '+ 夜间红外客流统计 PDF',
            actionType: 'open_add_source',
            payload: 'PRESET-PDF-SENSOR',
          },
        ],
      };
    }

    return {
      replyText: `当前知识图谱已映射 ${verifiedGraph.nodes.length} 个实体与 ${verifiedGraph.edges.length + pendingLeads.length} 条关联（基于 ${entityTypes.length} 类本体实体）。你可以让我切换分析透镜，或直接基于图谱起草研究简报。`,
      actions: [
        {
          id: `ACT-${seq}-1`,
          label: '打开知识图谱',
          actionType: 'goto_stage',
          payload: 'studio',
        },
        {
          id: `ACT-${seq}-2`,
          label: '生成研究框架',
          actionType: 'generate_artifact',
          payload: 'framework',
        },
      ],
    };
  },
};

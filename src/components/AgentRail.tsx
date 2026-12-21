import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp, Check, CheckCircle2, ChevronDown, ChevronUp, Copy, Download,
  Edit3, FileJson, FileText, Loader2, PanelRightClose, PanelRightOpen, Pause, Play, RotateCcw, ShieldCheck,
} from 'lucide-react';
import type {
  AgentActionChip, AgentMessage, EvidenceGapAction, GeneratedArtifact, PageUpdateNotice, StageId,
} from '../domain/data';
import type { ModelOnboardingStatus, TaskModelSlot } from '../domain/apiTypes';
import type { DerivedKnowledgeGraph } from '../domain/workspace';
import { downloadArtifactMarkdown, getArtifactMarkdownUrl } from '../api/client';
import { getStagesForLocale, sanitizeAgentUiText, useLocale } from '../domain/i18n';
import { resolveActiveConversationEngine, resolveEmbeddingDisplay } from '../domain/aiReadiness';
import { useTheme } from '../domain/theme';
import { WORKBENCH_TOKENS_DARK } from '../lib/designTokens';
import { SidekickModelSetupCard } from './SidekickModelSetupCard';
import { CLS_DISABLED } from './setupSharedUi';

export interface AgentWorkingState {
  prompt: string
  promptPersisted?: boolean
  steps: string[]
  skillChain?: string[]
  activeStepIdx: number
  activeSkill?: string
  streamingText?: string
  pageUpdate?: PageUpdateNotice | null
}

export interface AgentRailProps {
  projectId?: string
  isCase04Seed?: boolean
  stage: StageId
  contextLabel: string
  messages: AgentMessage[]
  graph: DerivedKnowledgeGraph
  open: boolean
  workingState: AgentWorkingState | null
  recentPageUpdate: PageUpdateNotice | null
  artifactHistory?: GeneratedArtifact[]
  modelStatus?: ModelOnboardingStatus | null
  modelSetupOpen?: boolean
  setupRequiredSlot?: TaskModelSlot | null
  prefillDraft?: { id: number, text: string } | null
  onOpenReportWorkbench?: (artifactId?: string) => void
  onOpenModelSetup?: () => void
  onOpenPluginConnect?: () => void
  onCloseModelSetup?: () => void
  onModelStatusUpdated?: (next: ModelOnboardingStatus) => void
  onRewriteArtifactSection?: (artifact: GeneratedArtifact, sectionIndex: number, instruction: string) => void
  onExportProjectJson?: () => void
  onToggleOpen: (nextOpen: boolean) => void
  onSendMessage: (text: string) => void
  onTriggerAction: (action: AgentActionChip) => void
  onTraceGraphItem: (itemId: string) => void
  onTriggerGapAction: (gap: EvidenceGapAction) => void
}

export interface ActiveEngineSummary {
  compactLabel: string
  shortLabel: string
  fullLabel: string
  configured: boolean
}

export const MATRIX_CALM_HEX = '#5282D1';
export const MATRIX_CREST_HEX = '#1871FF';
export const MATRIX_CUTOUT_HEX = '#EEF7FF';

type PromptTuple = readonly [zhLabel: string, zhPrompt: string, enLabel: string, enPrompt: string];
const pickPrompts = (rows: ReadonlyArray<PromptTuple>, isEn: boolean) =>
  rows.map(([zl, zp, el, ep]) => ({ label: isEn ? el : zl, prompt: isEn ? ep : zp }));

const SEED_PROMPTS: Record<StageId, ReadonlyArray<PromptTuple>> = {
  sources: [
    ['聚焦 #WO-612 矛盾', '聚焦工单 #WO-612 报修与熄灯矛盾相关切片', 'Focus #WO-612', 'Focus slices on the Work Order #WO-612 repair vs. blackout contradiction'],
    ['仅看视频', '仅保留视频模态切片', 'Video Only', 'Keep video modality slices only'],
    ['恢复全部摘录', '恢复全部切片', 'Reset Excerpts', 'Reset all slice filters'],
  ],
  ontology: [
    ['安全与感知', '切换到安全与感知透镜', 'Safety & Perception', 'Switch to the Safety & Perception lens'],
    ['运维故障链', '切换到运维故障链透镜', 'Ops & Fault Chain', 'Switch to the Ops & Fault Chain lens'],
    ['对比透镜', '对比安全与感知与运维故障链两套研究透镜', 'Compare Lenses', 'Compare the Safety & Perception and Ops & Fault Chain lenses'],
  ],
  studio: [
    ['高亮张力与假设', '在知识图谱中高亮核心张力与待查假设', 'Highlight Tensions', 'Highlight core tensions and hypotheses in the knowledge graph'],
    ['起草研究框架', '基于当前知识图谱起草一份研究框架', 'Draft Brief', 'Draft a research framework brief from the knowledge graph'],
    ['检查证据缺口', '当前图谱还缺少哪些关键证据？', 'Check Evidence Gaps', 'What key evidence gaps remain in the current graph?'],
  ],
  synthesis: [
    ['精修核心结论', '结合知识图谱张力与原文摘录，精修综合报告的核心结论章节', 'Refine Findings', 'Refine the core findings section with explicit graph tension and excerpt citations'],
    ['审计引用溯源', '审计当前综合报告每段论点是否具备充分的研究摘录支撑', 'Audit Citations', 'Audit every claim in the synthesis report for research excerpt provenance'],
    ['检查证据缺口', '当前综合报告还存在哪些未闭环的证据缺口？', 'Check Evidence Gaps', 'What unclosed evidence gaps remain in the synthesis report?'],
  ],
};

const CUSTOM_PROMPTS: Record<StageId, ReadonlyArray<PromptTuple>> = {
  sources: [
    ['讨论研究方案', '结合当前资料摘录，帮我讨论接下来的研究方案与分析思路', 'Discuss Study Plan', 'Discuss next analytical steps based on the current research excerpts'],
    ['对比文献观点', '对比当前各份资料的核心方法、实验指标与潜在张力', 'Compare Sources', 'Compare methods, metrics, and tensions across uploaded sources'],
    ['恢复全部摘录', '恢复全部切片', 'Reset Excerpts', 'Reset all slice filters'],
  ],
  ontology: [
    ['讨论本体方案', '结合当前聚焦摘录，讨论适合本课题的本体实体与关系设计方案', 'Discuss Schema', 'Discuss entity and relation schema design for the focused excerpts'],
    ['归纳 3 套透镜', '从聚焦切片归纳研究透镜', 'Induce 3 Lenses', 'Induce candidate analytical lenses from focused slices'],
    ['对比透镜', '对比当前已有研究透镜的分析侧重与取舍', 'Compare Lenses', 'Compare trade-offs across the available analytical lenses'],
  ],
  studio: [
    ['讨论发现与方案', '讨论当前图谱的核心发现、证据缺口与下一步研究方案', 'Discuss Findings', 'Discuss core graph findings, evidence gaps, and next steps'],
    ['高亮张力与假设', '在知识图谱中高亮核心张力与待查假设', 'Highlight Tensions', 'Highlight core tensions and hypotheses in the knowledge graph'],
    ['检查证据缺口', '当前图谱还缺少哪些关键证据？', 'Check Evidence Gaps', 'What key evidence gaps remain in the current graph?'],
  ],
  synthesis: SEED_PROMPTS.synthesis,
};

const STAGE_NEXT_STEPS: Record<StageId, ReadonlyArray<PromptTuple>> = {
  sources: [
    ['添加 R-04 继电箱巡检照片补齐硬件线索', '将 R-04 继电箱巡检照片加入本次调查', 'Add R-04 relay cabinet photo to cover hardware gaps', 'Ingest the R-04 Relay Cabinet inspection photo into this study'],
    ['对照聚焦摘录归纳 02 本体研究透镜', '从聚焦切片归纳研究透镜', 'Induce Stage 02 analytical lenses from focused excerpts', 'Induce analytical lenses from focused slices'],
  ],
  ontology: [
    ['补充社区信任维度以完善治理视角', '补充关注社区信任维度的新分析视角', 'Add a community trust entity dimension to the schema', 'Add a community trust entity dimension to the ontology'],
    ['进入 03 知识图谱审查跨源实体关系', '在知识图谱中高亮核心张力与待查假设', 'Inspect cross-source tensions in Stage 03 Knowledge Graph', 'Highlight core tensions and hypotheses in the knowledge graph'],
  ],
  studio: [
    ['核查工单 #WO-612 结单与现场实测张力', '在知识图谱中高亮核心张力与待查假设', 'Audit #WO-612 closure vs. field blackout tensions', 'Highlight core tensions and hypotheses in the knowledge graph'],
    ['生成按时间顺序排列的事件时间线简报', '基于当前知识图谱生成事件时间线', 'Generate a chronological evidence timeline brief', 'Generate a chronological timeline from the knowledge graph'],
  ],
  synthesis: [
    ['核验每段论点的研究摘录溯源', '审计当前综合报告每段论点是否具备充分的研究摘录支撑', 'Audit research excerpt citations across all sections', 'Audit every claim in the synthesis report for research excerpt provenance'],
    ['生成时间线版本对照验证因果链条', '基于当前知识图谱生成按时间顺序排列的事件时间线报告', 'Generate a chronological timeline synthesis version', 'Generate a chronological synthesis timeline version from the graph'],
  ],
};

const STAGE_PLACEHOLDER: Record<StageId, readonly [string, string]> = {
  sources: ['讨论研究方案、对比研究资料，或筛选并聚焦研究摘录…', 'Discuss study plans, compare sources, or filter research excerpts…'],
  ontology: ['讨论本体设计、归纳或切换研究透镜，或扩展实体类型…', 'Discuss ontology schemas, induce or switch lenses, or add entity types…'],
  studio: ['讨论研究发现、整理实体关系、高亮张力，或起草研究简报…', 'Explore findings, organize relations, highlight tensions, or draft a brief…'],
  synthesis: ['定向精修报告章节、核查摘录引用溯源，或改写研究框架…', 'Refine report sections, audit excerpt citations, or rewrite the synthesis…'],
};

const CLS_MINI_BTN = 'min-h-[26px] px-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer';
const CLS_STEP_ROW = 'w-full text-left py-1.5 px-1 border-b border-[var(--border-subtle)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink-body)] hover:text-[var(--ink)] flex items-center gap-1.5 cursor-pointer';
const CLS_USER_BUBBLE = 'self-end max-w-[88%] rounded-[8px] bg-[var(--subtle-hover)] text-[var(--ink)] px-3 py-2 space-y-1.5 text-[13px] leading-[1.55]';
const CLS_ASST_BUBBLE = 'self-start w-full bg-[var(--surface)] text-[var(--ink)] border border-[var(--border)] rounded-[8px] px-3 py-2.5 space-y-2 text-[13px] leading-[1.58]';
const CLS_ICON_BOX = 'rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] inline-flex items-center justify-center cursor-pointer';
const CLS_QUICK_BTN = `h-[26px] px-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] ${CLS_DISABLED} text-[11px] font-medium text-[var(--ink-secondary)] whitespace-nowrap cursor-pointer shrink-0`;
const CLS_PAUSE_BTN = 'w-[16px] h-[16px] rounded-[4px] bg-[var(--subtle)] hover:bg-[var(--accent-tint)] border border-[var(--border)] hover:border-[var(--accent-border)] text-[var(--ink-secondary)] hover:text-[var(--accent-text)] inline-flex items-center justify-center shrink-0 cursor-pointer p-0';
const CLS_REWRITE_BTN = 'min-h-[22px] px-2 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[10.5px] font-medium text-[var(--ink-secondary)] inline-flex items-center gap-1 shrink-0 cursor-pointer';

const isSuppressedAction = (act: AgentActionChip) => {
  if (act.actionType === 'restore_source') return false;
  const label = (act.label ?? '').trim();
  return act.actionType === 'open_model_setup' || !label || /✨/.test(label) || /^draft\s+(contradictions|design)\s+(memo|brief)$/i.test(label);
};

const [WAVE_COLS, WAVE_ROWS, WAVE_CELL, WAVE_T_MIN, WAVE_T_MAX, WAVE_INIT_CX, WAVE_MIN_CX, WAVE_MAX_CX, WAVE_SPEED] = [98, 9, 10, 1.5, 5.6, 32, -16, 114, 44];

export function lerpMatrixWaveHex(u: number, isDark = false): string {
  const t = Math.min(1, Math.pow(Math.max(0, Math.min(1, Number.isFinite(u) ? u : 0)), 1.15));
  const [r0, g0, b0] = isDark ? [0x3b, 0x6f, 0xd4] : [0x52, 0x82, 0xd1];
  const [r1, g1, b1] = isDark ? [0x3b, 0x7b, 0xf2] : [0x18, 0x71, 0xff];
  const h = (n: number) => Math.round(n).toString(16).padStart(2, '0');
  return `#${h(r0 + (r1 - r0) * t)}${h(g0 + (g1 - g0) * t)}${h(b0 + (b1 - b0) * t)}`;
}

export function computeMatrixWaveCell(u: number, isDark = false): { side: number, offset: number, rx: number, color: string } {
  const uc = Math.max(0, Math.min(1, Number.isFinite(u) ? u : 0));
  const side = Number((WAVE_CELL - (WAVE_T_MIN + Math.pow(uc, 1.7) * (WAVE_T_MAX - WAVE_T_MIN))).toFixed(3));
  const offset = Number(((WAVE_CELL - side) / 2).toFixed(3));
  return { side, offset, rx: Number(Math.min(1.05, side * 0.24).toFixed(3)), color: lerpMatrixWaveHex(uc, isDark) };
}

const colWave = (col: number, cx: number) => Math.exp(-((col - cx) ** 2) / (2 * 9.5 * 9.5));
const cellWave = (col: number, row: number, cx: number) => {
  const dx = col - cx;
  const dy = row - (4 + Math.sin(dx * 0.22) * 1.55);
  return Math.exp(-((dx * dx) / (2 * 9.5 * 9.5) + (dy * dy) / (2 * 4.6 * 4.6)));
};

export function formatActiveEngineSummary(modelStatus: ModelOnboardingStatus | null | undefined, locale: 'zh' | 'en'): ActiveEngineSummary {
  const r = resolveActiveConversationEngine(modelStatus, modelStatus ? Boolean(modelStatus.configured) : true, locale);
  return { compactLabel: r.compactLabel, shortLabel: r.shortLabel, fullLabel: r.fullLabel, configured: r.configured && r.isReady };
}

const MatrixWaveSvg = React.memo(
  function MatrixWaveSvg({ colRefs, cellRefs, isDark }: {
    colRefs: React.MutableRefObject<Array<SVGRectElement | null>>
    cellRefs: React.MutableRefObject<Array<SVGRectElement | null>>
    isDark: boolean
  }) {
    const cutoutHex = isDark ? WORKBENCH_TOKENS_DARK.matrixCutout : MATRIX_CUTOUT_HEX;
    const calmHex = isDark ? WORKBENCH_TOKENS_DARK.matrixCalm : MATRIX_CALM_HEX;
    const cols: React.ReactNode[] = [];
    const cells: React.ReactNode[] = [];
    for (let c = 0; c < WAVE_COLS; c += 1) {
      cols.push(
        <rect
          key={`c-${c}`} ref={(el) => { colRefs.current[c] = el; }}
          x={c * WAVE_CELL} y={0} width={10.18} height={WAVE_ROWS * WAVE_CELL}
          fill={lerpMatrixWaveHex(colWave(c, WAVE_INIT_CX), isDark)}
        />,
      );
      for (let r = 0; r < WAVE_ROWS; r += 1) {
        const cell = computeMatrixWaveCell(cellWave(c, r, WAVE_INIT_CX), isDark);
        cells.push(
          <rect
            key={`k-${c}-${r}`} ref={(el) => { cellRefs.current[c * WAVE_ROWS + r] = el; }}
            x={Number((c * WAVE_CELL + cell.offset).toFixed(3))} y={Number((r * WAVE_CELL + cell.offset).toFixed(3))}
            width={cell.side} height={cell.side} rx={cell.rx} fill={cutoutHex}
          />,
        );
      }
    }
    return (
      <svg viewBox="6 6 960 72" preserveAspectRatio="xMidYMid slice" shapeRendering="geometricPrecision" className="w-full h-full block" aria-hidden="true">
        <rect x={0} y={0} width={WAVE_COLS * WAVE_CELL} height={WAVE_ROWS * WAVE_CELL} fill={calmHex} />
        {cols}{cells}
      </svg>
    );
  },
  (prev, next) => prev.isDark === next.isDark,
);

function SidekickMatrixRipple({ paused }: { paused: boolean }) {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === 'dark';
  const colRefs = useRef<Array<SVGRectElement | null>>(new Array(WAVE_COLS).fill(null));
  const cellRefs = useRef<Array<SVGRectElement | null>>(new Array(WAVE_COLS * WAVE_ROWS).fill(null));
  const cxRef = useRef<number>(WAVE_INIT_CX);
  const [reduced, setReduced] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReduced(mql.matches);
    const onChange = (e: MediaQueryListEvent) => setReduced(e.matches);
    if (typeof mql.addEventListener !== 'function') return undefined;
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (paused || reduced || typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return undefined;
    let rafId = 0;
    let lastTime: number | null = null;
    const tick = (ts: number) => {
      if (lastTime === null) lastTime = ts;
      const dt = Math.min(0.1, Math.max(0, (ts - lastTime) / 1000));
      lastTime = ts;
      let cx = cxRef.current + dt * WAVE_SPEED;
      if (cx > WAVE_MAX_CX) cx = WAVE_MIN_CX + (cx - WAVE_MAX_CX);
      cxRef.current = cx;
      for (let c = 0; c < WAVE_COLS; c += 1) {
        colRefs.current[c]?.setAttribute('fill', lerpMatrixWaveHex(colWave(c, cx), isDark));
        for (let r = 0; r < WAVE_ROWS; r += 1) {
          const el = cellRefs.current[c * WAVE_ROWS + r];
          if (!el) continue;
          const cell = computeMatrixWaveCell(cellWave(c, r, cx), isDark);
          el.setAttribute('x', String(Number((c * WAVE_CELL + cell.offset).toFixed(3))));
          el.setAttribute('y', String(Number((r * WAVE_CELL + cell.offset).toFixed(3))));
          el.setAttribute('width', String(cell.side));
          el.setAttribute('height', String(cell.side));
          el.setAttribute('rx', String(cell.rx));
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => { if (rafId) window.cancelAnimationFrame(rafId); };
  }, [paused, reduced, isDark]);

  return (
    <div
      data-testid="sidekick-matrix-ripple"
      style={{ height: '18px', background: isDark ? WORKBENCH_TOKENS_DARK.matrixCutout : MATRIX_CUTOUT_HEX, borderBottom: 'none', overflow: 'hidden' }}
      className="w-full h-[18px] bg-[var(--accent-tint)] overflow-hidden shrink-0"
    >
      <MatrixWaveSvg colRefs={colRefs} cellRefs={cellRefs} isDark={isDark} />
    </div>
  );
}

function SidekickThinkingWaveCard({ workingState, engineCompactLabel, isEn }: {
  workingState: AgentWorkingState, engineCompactLabel: string, isEn: boolean
}) {
  const [paused, setPaused] = useState(false);
  const statusTitle = workingState.steps[workingState.activeStepIdx] ?? (isEn ? 'Thinking…' : '正在推理…');
  const pauseLabel = paused ? (isEn ? 'Resume wave animation' : '恢复波形动画') : (isEn ? 'Pause wave animation' : '暂停波形动画');
  return (
    <div
      role="status" aria-live="polite" data-testid="sidekick-working-card"
      style={{ width: '242px', maxWidth: '78%', height: '46px' }}
      className="self-start shrink-0 box-border rounded-[8px] border border-[var(--border)] bg-[var(--surface)] shadow-none overflow-hidden flex flex-col"
    >
      {workingState.activeSkill && <span className="sr-only">{workingState.activeSkill}</span>}
      <SidekickMatrixRipple paused={paused} />
      <div style={{ height: '26px', padding: '0 7px 0 9px' }} className="w-full h-[26px] bg-[var(--surface)] flex items-center justify-between gap-1.5 shrink-0">
        <div className="flex items-center gap-1 min-w-0 flex-1">
          <span className="text-[11.5px] font-semibold text-[var(--ink)] truncate">{statusTitle}</span>
          <span className="text-[10.5px] text-[var(--ink-secondary)] shrink-0 max-w-[82px] truncate">· {engineCompactLabel}</span>
        </div>
        <button
          type="button" data-testid="sidekick-matrix-pause-btn" aria-pressed={paused}
          aria-label={pauseLabel} title={paused ? (isEn ? 'Resume' : '恢复') : (isEn ? 'Pause' : '暂停')}
          onClick={() => setPaused((p) => !p)} style={{ width: '16px', height: '16px' }} className={CLS_PAUSE_BTN}
        >
          {paused ? <Play className="w-2 h-2" aria-hidden="true" /> : <Pause className="w-2 h-2" aria-hidden="true" />}
        </button>
      </div>
    </div>
  );
}

const SIDEKICK_BOLD_SPAN_RE = /\*\*([^\n]+?)\*\*/g;

export function renderSidekickInlineText(text: string): React.ReactNode {
  if (!text || !text.includes('**')) return text;
  const nodes: React.ReactNode[] = [];
  let lastIdx = 0;
  let matchIdx = 0;
  SIDEKICK_BOLD_SPAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SIDEKICK_BOLD_SPAN_RE.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(text.slice(lastIdx, match.index).replace(/\*\*/g, ''));
    }
    const inner = match[1]!.replace(/\*\*/g, '');
    if (inner) {
      nodes.push(
        <strong key={`sb-${matchIdx}`} className="font-semibold text-[var(--ink)]">
          {inner}
        </strong>,
      );
      matchIdx += 1;
    }
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < text.length) {
    nodes.push(text.slice(lastIdx).replace(/\*\*/g, ''));
  }
  return nodes.length === 1 ? nodes[0] : nodes;
}

const UpdatedBadge = ({ summary, isEn }: { summary: string, isEn: boolean }) => (
  <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[4px] bg-[var(--success-tint)] border border-[var(--success-border)] text-[var(--success-text)] text-[11.5px] font-semibold">
    <CheckCircle2 className="w-3 h-3 shrink-0" aria-hidden="true" />
    <span>{`${isEn ? 'Updated' : '已更新'} · ${sanitizeAgentUiText(summary, isEn).replace(/\*\*/g, '')}`}</span>
  </div>
);

const NextStepsList = ({ isEn, items, testId, className = 'pt-1 space-y-0.5' }: {
  isEn: boolean
  items: ReadonlyArray<{ key: string, label: string, title?: string, onClick: () => void, truncate?: boolean }>
  testId?: string
  className?: string
}) => (
  <div data-testid={testId} className={className}>
    <span className="block text-[11.5px] font-semibold text-[var(--ink-secondary)] pb-1 border-b border-[var(--border-subtle)]">
      {isEn ? 'Next Steps' : '下一步建议'}
    </span>
    {items.map((item) => (
      <button key={item.key} type="button" title={item.title} onClick={item.onClick} className={CLS_STEP_ROW}>
        <span aria-hidden="true" className="text-[var(--ink-secondary)] shrink-0">→</span>
        <span className={item.truncate ? 'truncate' : undefined}>{item.label}</span>
      </button>
    ))}
  </div>
);

const buildArtifactMd = (a: GeneratedArtifact) =>
  a.markdownContent?.trim()
    ? a.markdownContent
    : `${[`# ${a.title}`, '', `> ${a.subtitle}`, '', ...a.sections.flatMap((s) => [`## ${s.heading}`, '', s.body, ''])].join('\n').trim()}\n`;

function SidekickDeliverableCard({
  projectId, artifact, markdown, artifactHistory, graph, onTraceGraphItem,
  onOpenReportWorkbench, onTriggerGapAction, onRewriteSection, onExportProjectJson,
}: {
  projectId?: string
  artifact: GeneratedArtifact
  markdown: string
  artifactHistory?: GeneratedArtifact[]
  onOpenReportWorkbench?: AgentRailProps['onOpenReportWorkbench']
  graph: DerivedKnowledgeGraph
  onTraceGraphItem: (id: string) => void
  onTriggerGapAction: (gap: EvidenceGapAction) => void
  onRewriteSection?: (a: GeneratedArtifact, idx: number, instruction: string) => void
  onExportProjectJson?: () => void
}) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const t = (zh: string, en: string) => (isEn ? en : zh);

  const matchingVersions = useMemo(() => {
    const byKey = new Map<string, GeneratedArtifact>();
    for (const item of (artifactHistory ?? []).filter((a) => a.kind === artifact.kind)) {
      byKey.set(item.id ?? `v-${item.versionNo ?? 1}-${item.title}`, item);
    }
    const selfKey = artifact.id ?? `v-${artifact.versionNo ?? 1}-${artifact.title}`;
    if (!byKey.has(selfKey)) byKey.set(selfKey, artifact);
    return Array.from(byKey.values()).sort((a, b) => (a.versionNo ?? 1) - (b.versionNo ?? 1));
  }, [artifact, artifactHistory]);

  const initialVerIdx = useMemo(() => {
    const idx = matchingVersions.findIndex((v) => (artifact.id && v.id === artifact.id) || (artifact.versionNo !== undefined && v.versionNo === artifact.versionNo));
    return idx >= 0 ? idx : matchingVersions.length - 1;
  }, [artifact.id, artifact.versionNo, matchingVersions]);

  const [selectedVerIdx, setSelectedVerIdx] = useState(initialVerIdx);
  const [expandedIdx, setExpandedIdx] = useState<number | null>(0);
  const [copied, setCopied] = useState(false);
  const [rewriteIdx, setRewriteIdx] = useState<number | null>(null);
  const [rewriteDraft, setRewriteDraft] = useState('');
  const [entitiesExpanded, setEntitiesExpanded] = useState(false);

  useEffect(() => setSelectedVerIdx(initialVerIdx), [initialVerIdx]);
  const activeArtifact = matchingVersions[selectedVerIdx] ?? artifact;
  useEffect(() => setEntitiesExpanded(false), [activeArtifact.id, selectedVerIdx]);

  const { uniqueCitedNodes, uniqueCitedEdges } = useMemo(() => {
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    const edgeById = new Map(graph.edges.map((e) => [e.id, e]));
    const sn = new Set<string>();
    const se = new Set<string>();
    const nodes: DerivedKnowledgeGraph['nodes'] = [];
    const edges: DerivedKnowledgeGraph['edges'] = [];
    for (const sec of activeArtifact.sections) {
      for (const nid of sec.citedNodeIds) {
        if (!sn.has(nid) && nodeById.has(nid)) {
          sn.add(nid);
          nodes.push(nodeById.get(nid)!);
        }
      }
      for (const eid of sec.citedEdgeIds) {
        if (!se.has(eid) && edgeById.has(eid)) {
          se.add(eid);
          edges.push(edgeById.get(eid)!);
        }
      }
    }
    return { uniqueCitedNodes: nodes, uniqueCitedEdges: edges };
  }, [activeArtifact.sections, graph.edges, graph.nodes]);

  const activeMd = activeArtifact === artifact ? markdown || buildArtifactMd(activeArtifact) : buildArtifactMd(activeArtifact);
  const versionNo = activeArtifact.versionNo ?? selectedVerIdx + 1;
  const slug = (activeArtifact.title || 'fieldnotes-brief').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'fieldnotes-brief';
  const filename = `${slug}-v${versionNo}.md`;
  const serverMdUrl = projectId && activeArtifact.id ? getArtifactMarkdownUrl(projectId, activeArtifact.id) : null;
  const handleDownload = () => void downloadArtifactMarkdown(projectId ?? '', activeArtifact.id, activeMd, filename);
  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(activeMd);
    } catch { /* ignore */ }
    setCopied(true);
    if (typeof window !== 'undefined') window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div data-testid="sidekick-deliverable-card" className="mt-2 rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-3 space-y-2.5 text-[var(--ink)]">
      {onOpenReportWorkbench && (
        <button
          type="button" onClick={() => onOpenReportWorkbench(activeArtifact.id)}
          className={`w-full h-[30px] px-2.5 text-[12px] font-medium text-[var(--accent-text)] gap-1.5 ${CLS_ICON_BOX}`}
        >
          <FileText className="w-3.5 h-3.5" aria-hidden="true" />
          <span>{t('在宽屏综合报告工作台查看', 'Open in Widescreen Report Workbench')}</span>
        </button>
      )}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[13px] font-semibold leading-snug text-[var(--ink)]">{activeArtifact.title}</h3>
            {matchingVersions.length > 1 ? (
              <div
                role="group" aria-label={t('研究产物版本', 'Deliverable versions')}
                data-testid="deliverable-version-switcher"
                className="inline-flex items-center gap-0.5 p-0.5 rounded-[6px] bg-[var(--subtle)] border border-[var(--border)]"
              >
                {matchingVersions.map((ver, idx) => {
                  const vNum = ver.versionNo ?? idx + 1;
                  const active = idx === selectedVerIdx;
                  const verCls = active
                    ? 'bg-[var(--accent-tint)] border-[var(--accent-border)] font-semibold text-[var(--accent-text)]'
                    : 'border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink)]';
                  return (
                    <button
                      key={ver.id ?? `v-${vNum}`} type="button" aria-pressed={active}
                      data-testid={`deliverable-version-v${vNum}`} onClick={() => setSelectedVerIdx(idx)}
                      className={`px-2 py-0.5 rounded-[4px] border text-[10.5px] tabular-nums cursor-pointer transition-colors ${verCls}`}
                    >
                      v{vNum}
                    </button>
                  );
                })}
              </div>
            ) : <span className="px-2 py-0.5 rounded-[4px] bg-[var(--subtle)] text-[10.5px] font-medium text-[var(--ink-secondary)] tabular-nums">v{versionNo}</span>}
          </div>
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[4px] bg-[var(--success-tint)] text-[var(--success-text)] text-[11px] font-medium">
            <ShieldCheck className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span>
              {t(
                `基于 ${activeArtifact.groundedEdgeCount} 条关联 · ${activeArtifact.groundedNodeCount} 个实体溯源`,
                `Grounded in ${activeArtifact.groundedEdgeCount} relations · ${activeArtifact.groundedNodeCount} entities`,
              )}
            </span>
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1 shrink-0">
          <button type="button" onClick={() => void handleCopy()} className={`${CLS_MINI_BTN} text-[var(--ink-body)]`}>
            {copied ? <Check className="w-3 h-3 text-[var(--success-text)]" aria-hidden="true" /> : <Copy className="w-3 h-3 text-[var(--ink-secondary)]" aria-hidden="true" />}
            <span>{copied ? t('已复制', 'Copied') : t('复制 MD', 'Copy MD')}</span>
          </button>
          {serverMdUrl ? (
            <a
              href={serverMdUrl} download={filename} data-testid="deliverable-download-md"
              onClick={(e) => {
                e.preventDefault();
                handleDownload();
              }}
              aria-label={t('下载 Markdown', 'Download Markdown')} title={t('下载带溯源的 Markdown', 'Download grounded Markdown')} className={CLS_MINI_BTN}
            >
              <Download className="w-3 h-3" aria-hidden="true" /><span>MD</span>
            </a>
          ) : (
            <button
              type="button" data-testid="deliverable-download-md" onClick={handleDownload}
              aria-label={t('下载 Markdown', 'Download Markdown')} title={t('下载 Markdown', 'Download Markdown')} className={CLS_MINI_BTN}
            >
              <Download className="w-3 h-3" aria-hidden="true" /><span>MD</span>
            </button>
          )}
          {onExportProjectJson && (
            <button type="button" data-testid="deliverable-export-json" onClick={onExportProjectJson} title={t('导出完整项目 JSON 备份', 'Export full project JSON backup')} className={CLS_MINI_BTN}>
              <FileJson className="w-3 h-3" aria-hidden="true" /><span>JSON</span>
            </button>
          )}
        </div>
      </div>

      <div className="divide-y divide-[var(--border-subtle)] rounded-[8px] border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
        {activeArtifact.sections.map((sec, idx) => {
          const isExp = expandedIdx === idx;
          const isRewriting = rewriteIdx === idx;
          return (
            <div key={`${idx}-${sec.heading}`} className="p-2.5 space-y-1.5">
              <div className="flex items-start justify-between gap-2">
                <button
                  type="button" aria-expanded={isExp} onClick={() => setExpandedIdx(isExp ? null : idx)}
                  className="flex-1 min-w-0 text-left flex items-start justify-between gap-2 cursor-pointer group"
                >
                  <div className="min-w-0 space-y-0.5">
                    <p className="text-[12px] font-semibold text-[var(--ink)] group-hover:text-[var(--accent-text)]">{sec.heading}</p>
                    <p className={`text-[11.5px] text-[var(--ink-secondary)] leading-snug ${!isExp ? 'line-clamp-2' : ''}`}>{sec.takeaway}</p>
                  </div>
                  {isExp
                    ? <ChevronUp className="w-3.5 h-3.5 text-[var(--ink-secondary)] shrink-0 mt-0.5" aria-hidden="true" />
                    : <ChevronDown className="w-3.5 h-3.5 text-[var(--ink-secondary)] shrink-0 mt-0.5" aria-hidden="true" />}
                </button>
                {onRewriteSection && (
                  <button
                    type="button" data-testid={`rewrite-section-btn-${idx}`} title={t('行内改写此章节', 'Rewrite this section inline')}
                    onClick={() => {
                      setRewriteIdx(isRewriting ? null : idx);
                      setRewriteDraft('');
                    }}
                    className={CLS_REWRITE_BTN}
                  >
                    <Edit3 className="w-2.5 h-2.5" aria-hidden="true" /><span>{t('改写', 'Rewrite')}</span>
                  </button>
                )}
              </div>
              <div className="fn-accordion" data-open={isExp ? 'true' : 'false'}>
                <div className="fn-accordion-inner">
                  <p className="pt-1.5 border-t border-[var(--border-subtle)] text-[12px] leading-relaxed text-[var(--ink-body)]">{sec.body}</p>
                </div>
              </div>
              {isRewriting && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const c = rewriteDraft.trim();
                    if (!c) return;
                    onRewriteSection?.(activeArtifact, idx, c);
                    setRewriteDraft('');
                    setRewriteIdx(null);
                  }}
                  className="pt-1.5 flex items-center gap-1.5"
                >
                  <input
                    type="text" value={rewriteDraft} onChange={(e) => setRewriteDraft(e.target.value)}
                    placeholder={t(`针对「${sec.heading}」的改写要求（如：强化硬件故障根因分析）…`, `Rewrite instruction for "${sec.heading}" (e.g. emphasize hardware fault root cause)…`)}
                    aria-label={t(`改写「${sec.heading}」的要求`, `Rewrite instruction for ${sec.heading}`)}
                    className={[
                      'flex-1 min-w-0 h-7 rounded-[6px] border border-[var(--border)] bg-[var(--surface)]',
                      'px-2.5 text-[11.5px] text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]',
                    ].join(' ')}
                  />
                  <button
                    type="submit" disabled={!rewriteDraft.trim()}
                    className={[
                      'min-h-[28px] px-2.5 rounded-[6px] border border-[var(--accent-border)] bg-[var(--accent-tint)] hover:bg-[var(--accent-border)]',
                      `${CLS_DISABLED} text-[var(--accent-text)] text-[11px] font-semibold cursor-pointer transition-colors`,
                    ].join(' ')}
                  >
                    {t('应用', 'Apply')}
                  </button>
                </form>
              )}
            </div>
          );
        })}
      </div>

      {(uniqueCitedNodes.length > 0 || uniqueCitedEdges.length > 0) && (
        <div data-testid="deliverable-entities-summary">
          <div className="flex items-center justify-between gap-2 py-1 px-0.5 border-b border-[var(--border-subtle)]">
            <span className="text-[11.5px] font-medium text-[var(--ink-secondary)] truncate">
              {uniqueCitedNodes.length > 0
                ? t(`关联实体 · ${uniqueCitedNodes.length} 个`, `Grounded entities · ${uniqueCitedNodes.length}`)
                : t(`关联关系 · ${uniqueCitedEdges.length} 条`, `Grounded relations · ${uniqueCitedEdges.length}`)}
            </span>
            <button
              type="button" data-testid="deliverable-entities-toggle" aria-expanded={entitiesExpanded}
              onClick={() => setEntitiesExpanded((v) => !v)}
              className="text-[11px] font-medium text-[var(--accent-text)] hover:underline shrink-0 cursor-pointer"
            >
              {entitiesExpanded ? t('收起 ▴', 'Collapse ▴') : t('展开 ▾', 'Expand ▾')}
            </button>
          </div>
          {entitiesExpanded && (
            <div data-testid="deliverable-entities-list" className="mt-1.5 max-h-[148px] overflow-y-auto fn-scroll space-y-1 pr-0.5">
              {uniqueCitedNodes.map((node) => (
                <button
                  key={node.id} type="button" data-testid="deliverable-entity-chip" title={node.name} onClick={() => onTraceGraphItem(node.id)}
                  className="block shrink-0 min-h-[26px] leading-[1.35] w-full text-left truncate px-2 py-1 rounded-[5px] bg-[var(--surface)] border border-[var(--border)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--ink-body)] cursor-pointer"
                >
                  {node.name}
                </button>
              ))}
              {uniqueCitedEdges.map((edge) => (
                <button
                  key={edge.id} type="button" data-testid="deliverable-relation-chip" title={edge.relationLabel} onClick={() => onTraceGraphItem(edge.id)}
                  className="block shrink-0 min-h-[26px] leading-[1.35] w-full text-left truncate px-2 py-1 rounded-[5px] bg-[var(--subtle)] border border-[var(--border)] hover:border-[var(--accent)] text-[11px] font-medium text-[var(--accent-text)] cursor-pointer"
                >
                  {edge.relationLabel}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {activeArtifact.evidenceGaps.length > 0 && (
        <NextStepsList
          isEn={isEn}
          items={activeArtifact.evidenceGaps.slice(0, 3).map((gap) => ({ key: gap.id, label: gap.label, title: gap.detail, truncate: true, onClick: () => onTriggerGapAction(gap) }))}
        />
      )}
    </div>
  );
}

export function AgentRail({
  projectId, isCase04Seed, stage, contextLabel, messages, graph, open, workingState, recentPageUpdate,
  artifactHistory, modelStatus = null, modelSetupOpen, setupRequiredSlot = null, prefillDraft = null,
  onOpenReportWorkbench, onOpenPluginConnect, onCloseModelSetup, onModelStatusUpdated,
  onRewriteArtifactSection, onExportProjectJson, onToggleOpen, onSendMessage, onTriggerAction,
  onTraceGraphItem, onTriggerGapAction,
}: AgentRailProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const t = (zh: string, en: string) => (isEn ? en : zh);
  const [draft, setDraft] = useState('');
  const [contextExpanded, setContextExpanded] = useState(false);
  const dockRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const latestSetupMsgIdx = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) if (messages[i]?.modelSetupCard) return i;
    return -1;
  }, [messages]);
  const isSetupCardVisible = modelSetupOpen !== undefined ? modelSetupOpen : latestSetupMsgIdx !== -1;
  const threadOpen = open || isSetupCardVisible || Boolean(workingState);

  useEffect(() => {
    if (!prefillDraft?.text) return;
    setDraft(prefillDraft.text);
    if (!open) onToggleOpen(true);
    if (typeof window !== 'undefined') window.setTimeout(() => textareaRef.current?.focus(), 60);
  }, [prefillDraft?.id, prefillDraft?.text]);

  useEffect(() => {
    if (threadOpen && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [messages.length, workingState?.activeStepIdx, workingState?.prompt, workingState?.streamingText, threadOpen, isSetupCardVisible]);

  const expandDock = () => {
    onToggleOpen(true);
    if (typeof window !== 'undefined') window.setTimeout(() => textareaRef.current?.focus(), 60);
  };
  const minimizeDock = () => {
    if (isSetupCardVisible) onCloseModelSetup?.();
    if (open) onToggleOpen(false);
  };
  const submitDraft = () => {
    const clean = draft.trim();
    if (!clean || workingState) return;
    if (!open) onToggleOpen(true);
    onSendMessage(clean);
    setDraft('');
  };
  const fallbackRewrite = (art: GeneratedArtifact, idx: number, instruction: string) => {
    if (onRewriteArtifactSection) return onRewriteArtifactSection(art, idx, instruction);
    const heading = art.sections[idx]?.heading ?? t(`第 ${idx + 1} 节`, `Section ${idx + 1}`);
    onSendMessage(t(`改写「${art.title}」的「${heading}」章节：${instruction}`, `Rewrite section "${heading}" of "${art.title}": ${instruction}`));
  };
  const setupCardEl = (
    <SidekickModelSetupCard
      modelStatus={modelStatus} requiredSlot={setupRequiredSlot}
      onStatusUpdated={onModelStatusUpdated} onOpenPluginConnect={onOpenPluginConnect} onClose={onCloseModelSetup}
    />
  );

  const userTurnCount = messages.filter((m) => m.role === 'user').length;
  const quickPrompts = pickPrompts((isCase04Seed === false ? CUSTOM_PROMPTS : SEED_PROMPTS)[stage], isEn).slice(0, 3);
  const nextSteps = pickPrompts(STAGE_NEXT_STEPS[stage], isEn);
  const engineSummary = useMemo(() => formatActiveEngineSummary(modelStatus, locale), [modelStatus, locale]);
  const embeddingDisplay = useMemo(() => resolveEmbeddingDisplay(modelStatus, locale), [modelStatus, locale]);
  const stageMeta = getStagesForLocale(locale).find((s) => s.id === stage);
  const hasMessageNextSteps = useMemo(
    () => messages.some((m) => (m.actions ?? []).some((a) => !isSuppressedAction(a)) || Boolean(m.artifact?.evidenceGaps?.length)),
    [messages],
  );
  const visibleAnchors = contextExpanded ? graph.nodes : graph.nodes.slice(0, 4);
  const asideCls = threadOpen
    ? 'fixed inset-y-[52px] right-0 z-40 w-[min(340px,100vw)] lg:static lg:inset-auto lg:z-auto lg:w-[300px] xl:w-[336px] shrink-0 h-[calc(100dvh-52px)] lg:h-full flex flex-col'
    : 'hidden lg:flex lg:w-[44px] shrink-0 h-full flex-col';

  const activeThreadView = (
  <div className="fn-reveal flex flex-col h-full min-h-0">
    <div className="px-3.5 h-[44px] border-b border-[var(--border)] bg-[var(--rail-bg)] flex items-center justify-between gap-2 shrink-0">
      <div className="flex items-center gap-1.5 min-w-0">
        <span className="text-[13px] font-semibold text-[var(--ink)] shrink-0">Sidekick</span>
        <span className="text-[12px] text-[var(--ink-secondary)] truncate">· {stageMeta ? `${stageMeta.step} ${stageMeta.label}` : contextLabel}</span>
        {modelStatus && engineSummary.configured && <span data-testid="sidekick-active-model-badge" className="sr-only">{engineSummary.shortLabel}</span>}
        {modelStatus && <span data-testid="sidekick-embedding-status" className="sr-only">{embeddingDisplay.badgeLabel}</span>}
      </div>
      <button
        type="button" data-testid="sidekick-collapse-btn" onClick={minimizeDock}
        aria-label={t('收起 Sidekick', 'Minimize Sidekick')} title={t('收起右侧 Sidekick 栏', 'Collapse Sidekick Dock')}
        className={`h-[26px] w-[26px] text-[var(--ink-secondary)] hover:text-[var(--ink)] shrink-0 ${CLS_ICON_BOX}`}
      >
        <PanelRightClose className="w-3.5 h-3.5" aria-hidden="true" />
      </button>
    </div>

    {recentPageUpdate && (
      <div className="px-3.5 py-1.5 border-b border-[var(--border)] bg-[var(--success-tint)] text-[var(--success-text)] text-[12px] font-medium flex items-start gap-1.5 shrink-0">
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
        <span className="min-w-0 flex-1 whitespace-normal break-words leading-snug" title={recentPageUpdate.summary}>{recentPageUpdate.summary}</span>
      </div>
    )}

    <div className="fn-accordion flex-1 min-h-0 flex flex-col" data-open={threadOpen ? 'true' : 'false'}>
      <div className="fn-accordion-inner flex-1 min-h-0 flex flex-col">
        {graph.nodes.length > 0 && (
          <div data-testid="sidekick-context-anchors" className="px-3 py-2 border-b border-[var(--border)] bg-[var(--rail-bg)] space-y-1.5 shrink-0">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11.5px] font-semibold text-[var(--ink-secondary)]">
                {t(`上下文锚点 · ${graph.nodes.length} 个实体`, `Context Anchors · ${graph.nodes.length} ${graph.nodes.length === 1 ? 'entity' : 'entities'}`)}
              </span>
              {graph.nodes.length > 4 && (
                <button
                  type="button" data-testid="sidekick-context-toggle" aria-expanded={contextExpanded}
                  onClick={() => setContextExpanded((p) => !p)}
                  className="text-[11px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer shrink-0 whitespace-nowrap"
                >
                  {contextExpanded ? t('收起 ▴', 'Collapse ▴') : t('展开全部 ▾', 'Show all ▾')}
                </button>
              )}
            </div>
            <div className={`flex flex-wrap items-center justify-start gap-1.5 ${contextExpanded ? 'max-h-[156px] overflow-y-auto fn-scroll pr-0.5' : ''}`}>
              {visibleAnchors.map((node) => (
                <button
                  key={node.id} type="button" onClick={() => onTraceGraphItem(node.id)}
                  className={[
                    'px-2 py-0.5 rounded-[5px] bg-[var(--surface)] border border-[var(--border)]',
                    'hover:border-[var(--border-hover)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--ink-body)]',
                    'text-left cursor-pointer transition-colors max-w-full truncate',
                  ].join(' ')}
                >
                  {node.name}
                </button>
              ))}
            </div>
          </div>
        )}

        <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto fn-scroll px-3 py-2.5 flex flex-col gap-2">
          {messages.map((msg, idx) => {
            const visibleActions = (msg.actions ?? []).filter((act) => !isSuppressedAction(act));
            return (
              <div key={`${idx}-${msg.id}`} className={msg.role === 'user' ? CLS_USER_BUBBLE : CLS_ASST_BUBBLE}>
                {msg.pageUpdate && <UpdatedBadge summary={msg.pageUpdate.summary} isEn={isEn} />}
                <p className="whitespace-pre-wrap break-words">
                  {msg.role === 'agent' ? renderSidekickInlineText(msg.text) : msg.text}
                </p>
                {isSetupCardVisible && idx === latestSetupMsgIdx && setupCardEl}
                {msg.artifact && (
                  <div className="space-y-2">
                    <SidekickDeliverableCard
                      projectId={projectId} artifact={msg.artifact} markdown={msg.artifactMarkdown ?? buildArtifactMd(msg.artifact)}
                      artifactHistory={artifactHistory} graph={graph} onTraceGraphItem={onTraceGraphItem}
                      onOpenReportWorkbench={onOpenReportWorkbench} onTriggerGapAction={onTriggerGapAction}
                      onRewriteSection={fallbackRewrite} onExportProjectJson={onExportProjectJson}
                    />
                  </div>
                )}
                {visibleActions.length > 0 && (
                  <div className="pt-1 space-y-0.5">
                    <span className="block text-[11.5px] font-semibold text-[var(--ink-secondary)] pb-1 border-b border-[var(--border-subtle)]">
                      {isEn ? 'Next Steps' : '下一步建议'}
                    </span>
                    {visibleActions.map((act) => {
                      const isRestore = act.actionType === 'restore_source';
                      return (
                        <button
                          key={act.id}
                          type="button"
                          data-testid={isRestore ? 'agent-action-restore-source' : undefined}
                          onClick={() => onTriggerAction(act)}
                          className={CLS_STEP_ROW}
                        >
                          {isRestore
                            ? <RotateCcw className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
                            : <span aria-hidden="true" className="text-[var(--ink-secondary)] shrink-0">→</span>}
                          <span className={`truncate ${isRestore ? 'text-[var(--accent-text)]' : ''}`}>
                            {sanitizeAgentUiText(act.label.replace(/\s*→\s*$/, ''), isEn)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}

          {isSetupCardVisible && latestSetupMsgIdx === -1 && setupCardEl}

          {!workingState && !hasMessageNextSteps && nextSteps.length > 0 && (
            <NextStepsList
              isEn={isEn} testId="sidekick-next-steps" className="pt-1.5 space-y-0.5"
              items={nextSteps.map((step) => ({ key: step.label, label: sanitizeAgentUiText(step.label, isEn), onClick: () => onSendMessage(step.prompt) }))}
            />
          )}

          {workingState && (
            <>
              {!workingState.promptPersisted && (
                <div className={CLS_USER_BUBBLE}><p className="whitespace-pre-wrap break-words">{workingState.prompt}</p></div>
              )}
              <SidekickThinkingWaveCard workingState={workingState} engineCompactLabel={engineSummary.compactLabel} isEn={isEn} />
              {(workingState.streamingText || workingState.pageUpdate) && (
                <div className={CLS_ASST_BUBBLE}>
                  {workingState.pageUpdate && <UpdatedBadge summary={workingState.pageUpdate.summary} isEn={isEn} />}
                  {workingState.streamingText && (
                    <p data-testid="sidekick-streaming-text" className="text-[13px] leading-[1.58] text-[var(--ink)] whitespace-pre-wrap break-words">
                      {renderSidekickInlineText(workingState.streamingText)}
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>

    <div className="border-t border-[var(--border)] bg-[var(--rail-bg)] px-3 py-2.5 space-y-2 shrink-0">
      <div data-testid="sidekick-quick-actions" className="flex flex-wrap items-center gap-1.5">
        {quickPrompts.map((item) => (
          <button key={item.label} type="button" disabled={Boolean(workingState)} onClick={() => onSendMessage(item.prompt)} className={CLS_QUICK_BTN}>
            {item.label}
          </button>
        ))}
      </div>
      <form onSubmit={(e) => {
        e.preventDefault();
        submitDraft();
      }}>
        <label htmlFor="sidekick-floating-input" className="sr-only">{t('向 Sidekick 提问当前页面内容', 'Ask Sidekick about the current view')}</label>
        <div className="flex items-end gap-2 rounded-[8px] border border-[var(--border)] bg-[var(--surface)] focus-within:border-[var(--accent)] px-2.5 py-1.5 transition-colors">
          <textarea
            ref={textareaRef} id="sidekick-floating-input" rows={2} value={draft} disabled={Boolean(workingState)}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.key === 'Enter' && (!e.shiftKey || e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                submitDraft();
              }
            }}
            placeholder={STAGE_PLACEHOLDER[stage][isEn ? 1 : 0]}
            className={[
              'flex-1 min-w-0 max-h-[96px] bg-transparent border-0 resize-none text-[13px] leading-[1.5]',
              'text-[var(--ink)] placeholder:text-[var(--ink-secondary)] focus:outline-none py-0.5 disabled:text-[var(--disabled-ink)] disabled:opacity-100',
            ].join(' ')}
          />
          <button
            type="submit" disabled={!draft.trim() || Boolean(workingState)}
            aria-label={t('发送消息给 Sidekick', 'Send message to Sidekick')} title={t('发送 (Enter)', 'Send (Enter)')}
            className={[
              'h-8 w-8 rounded-[6px] border border-[var(--accent-border)] bg-[var(--accent-tint)] hover:bg-[var(--accent-border)]',
              `text-[var(--accent-text)] ${CLS_DISABLED} inline-flex items-center justify-center shrink-0 cursor-pointer transition-colors`,
            ].join(' ')}
          >
            {workingState ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <ArrowUp className="w-4 h-4" aria-hidden="true" />}
          </button>
        </div>
      </form>
    </div>
  </div>
  );

  return (
    <aside aria-label={t('Sidekick 指令与对话栏', 'Sidekick command and thread bar')} data-testid="sidekick-right-dock" className={asideCls}>
      <div ref={dockRef} className="fn-dock-shell lg-dock w-full h-full flex flex-col bg-[var(--rail-bg)] border-l border-[var(--border)] rounded-none overflow-hidden">
        {!threadOpen ? (
          <div className="flex flex-col items-center py-3 px-1.5 gap-3 h-full">
            <button
              type="button" onClick={expandDock} className={`h-8 w-8 text-[var(--ink)] ${CLS_ICON_BOX}`}
              aria-label={t('展开 Sidekick 输入栏', 'Expand Sidekick composer')} title={t('展开右侧 Sidekick 栏', 'Expand Sidekick Dock')}
            >
              <PanelRightOpen className="w-4 h-4" aria-hidden="true" />
            </button>
            <button
              type="button" onClick={expandDock} aria-label={t('展开 Sidekick 对话记录', 'Expand Sidekick thread')}
              className="flex flex-col items-center gap-1.5 py-2 px-0.5 rounded-[6px] hover:bg-[var(--subtle-hover)] text-[var(--ink-secondary)] hover:text-[var(--ink)] cursor-pointer"
            >
              <span className="[writing-mode:vertical-rl] text-[11.5px] font-medium tracking-wider">Sidekick</span>
              {userTurnCount > 0 && (
                <span
                  data-testid="sidekick-collapsed-count-badge"
                  className={[
                    'px-1 py-0.5 rounded-[4px] border border-[var(--accent-border)] bg-[var(--accent-tint)]',
                    'text-[10.5px] leading-none whitespace-nowrap font-semibold text-[var(--accent-text)] tabular-nums',
                  ].join(' ')}
                >
                  {messages.length}
                </span>
              )}
            </button>
          </div>
        ) : (
          activeThreadView
        )}
      </div>
    </aside>
  );
}

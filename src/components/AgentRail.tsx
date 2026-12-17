import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Edit3,
  FileJson,
  FileText,
  Loader2,
  PanelRightClose,
  PanelRightOpen,
  Pause,
  Play,
  ShieldCheck,
} from 'lucide-react';
import type {
  AgentActionChip,
  AgentMessage,
  EvidenceGapAction,
  GeneratedArtifact,
  PageUpdateNotice,
  StageId,
} from '../domain/data';
import type {
  ModelOnboardingStatus,
  TaskModelSlot,
} from '../domain/apiTypes';
import type { DerivedKnowledgeGraph } from '../domain/workspace';
import {
  downloadArtifactMarkdown,
  getArtifactMarkdownUrl,
} from '../api/client';
import {
  getStagesForLocale,
  sanitizeAgentUiText,
  useLocale,
} from '../domain/i18n';
import { useTheme } from '../domain/theme';
import { WORKBENCH_TOKENS_DARK } from '../lib/designTokens';
import { SidekickModelSetupCard } from './SidekickModelSetupCard';

export interface AgentWorkingState {
  prompt: string;
  promptPersisted?: boolean;
  steps: string[];
  skillChain?: string[];
  activeStepIdx: number;
  activeSkill?: string;
  streamingText?: string;
  pageUpdate?: PageUpdateNotice | null;
}

export interface AgentRailProps {
  projectId?: string;
  isCase04Seed?: boolean;
  stage: StageId;
  contextLabel: string;
  messages: AgentMessage[];
  graph: DerivedKnowledgeGraph;
  open: boolean;
  workingState: AgentWorkingState | null;
  recentPageUpdate: PageUpdateNotice | null;
  artifactHistory?: GeneratedArtifact[];
  modelStatus?: ModelOnboardingStatus | null;
  modelSetupOpen?: boolean;
  setupRequiredSlot?: TaskModelSlot | null;
  prefillDraft?: { id: number; text: string } | null;
  onOpenReportWorkbench?: (artifactId?: string) => void;
  onOpenModelSetup?: () => void;
  onOpenPluginConnect?: () => void;
  onCloseModelSetup?: () => void;
  onModelStatusUpdated?: (next: ModelOnboardingStatus) => void;
  onRewriteArtifactSection?: (
    artifact: GeneratedArtifact,
    sectionIndex: number,
    instruction: string,
  ) => void;
  onExportProjectJson?: () => void;
  onToggleOpen: (nextOpen: boolean) => void;
  onSendMessage: (text: string) => void;
  onTriggerAction: (action: AgentActionChip) => void;
  onTraceGraphItem: (itemId: string) => void;
  onTriggerGapAction: (gap: EvidenceGapAction) => void;
}

const STAGE_PROMPTS: Record<
  StageId,
  ReadonlyArray<{ label: string; prompt: string }>
> = {
  sources: [
    {
      label: '聚焦 #WO-612 矛盾',
      prompt: '聚焦工单 #WO-612 报修与熄灯矛盾相关切片',
    },
    { label: '仅看视频', prompt: '仅保留视频模态切片' },
    { label: '恢复全部摘录', prompt: '恢复全部切片' },
  ],
  ontology: [
    {
      label: '安全与感知',
      prompt: '切换到安全与感知透镜',
    },
    {
      label: '运维故障链',
      prompt: '切换到运维故障链透镜',
    },
    {
      label: '对比透镜',
      prompt: '对比安全与感知与运维故障链两套研究透镜',
    },
  ],
  studio: [
    {
      label: '高亮张力与假设',
      prompt: '在知识图谱中高亮核心张力与待查假设',
    },
    {
      label: '起草研究框架',
      prompt: '基于当前知识图谱起草一份研究框架',
    },
    {
      label: '检查证据缺口',
      prompt: '当前图谱还缺少哪些关键证据？',
    },
  ],
  synthesis: [
    {
      label: '精修核心结论',
      prompt: '结合知识图谱张力与原文摘录，精修综合报告的核心结论章节',
    },
    {
      label: '审计引用溯源',
      prompt: '审计当前综合报告每段论点是否具备充分的研究摘录支撑',
    },
    {
      label: '检查证据缺口',
      prompt: '当前综合报告还存在哪些未闭环的证据缺口？',
    },
  ],
};

const CUSTOM_PROJECT_STAGE_PROMPTS: Record<
  StageId,
  ReadonlyArray<{ label: string; prompt: string }>
> = {
  sources: [
    {
      label: '讨论研究方案',
      prompt: '结合当前资料摘录，帮我讨论接下来的研究方案与分析思路',
    },
    {
      label: '对比文献观点',
      prompt: '对比当前各份资料的核心方法、实验指标与潜在张力',
    },
    { label: '恢复全部摘录', prompt: '恢复全部切片' },
  ],
  ontology: [
    {
      label: '讨论本体方案',
      prompt: '结合当前聚焦摘录，讨论适合本课题的本体实体与关系设计方案',
    },
    {
      label: '归纳 3 套透镜',
      prompt: '从聚焦切片归纳研究透镜',
    },
    {
      label: '对比透镜',
      prompt: '对比当前已有研究透镜的分析侧重与取舍',
    },
  ],
  studio: [
    {
      label: '讨论发现与方案',
      prompt: '讨论当前图谱的核心发现、证据缺口与下一步研究方案',
    },
    {
      label: '高亮张力与假设',
      prompt: '在知识图谱中高亮核心张力与待查假设',
    },
    {
      label: '检查证据缺口',
      prompt: '当前图谱还缺少哪些关键证据？',
    },
  ],
  synthesis: [
    {
      label: '精修核心结论',
      prompt: '结合知识图谱张力与原文摘录，精修综合报告的核心结论章节',
    },
    {
      label: '审计引用溯源',
      prompt: '审计当前综合报告每段论点是否具备充分的研究摘录支撑',
    },
    {
      label: '检查证据缺口',
      prompt: '当前综合报告还存在哪些未闭环的证据缺口？',
    },
  ],
};

const STAGE_PLACEHOLDER: Record<StageId, string> = {
  sources: '讨论研究方案、对比研究资料，或筛选并聚焦研究摘录…',
  ontology: '讨论本体设计、归纳或切换研究透镜，或扩展实体类型…',
  studio: '讨论研究发现、整理实体关系、高亮张力，或起草研究简报…',
  synthesis: '定向精修报告章节、核查摘录引用溯源，或改写研究框架…',
};

const STAGE_PROMPTS_EN: Record<
  StageId,
  ReadonlyArray<{ label: string; prompt: string }>
> = {
  sources: [
    {
      label: 'Focus #WO-612',
      prompt: 'Focus slices on the Work Order #WO-612 repair vs. blackout contradiction',
    },
    { label: 'Video Only', prompt: 'Keep video modality slices only' },
    { label: 'Reset Excerpts', prompt: 'Reset all slice filters' },
  ],
  ontology: [
    {
      label: 'Safety & Perception',
      prompt: 'Switch to the Safety & Perception lens',
    },
    {
      label: 'Ops & Fault Chain',
      prompt: 'Switch to the Ops & Fault Chain lens',
    },
    {
      label: 'Compare Lenses',
      prompt: 'Compare the Safety & Perception and Ops & Fault Chain lenses',
    },
  ],
  studio: [
    {
      label: 'Highlight Tensions',
      prompt: 'Highlight core tensions and hypotheses in the knowledge graph',
    },
    {
      label: 'Draft Brief',
      prompt: 'Draft a research framework brief from the knowledge graph',
    },
    {
      label: 'Check Evidence Gaps',
      prompt: 'What key evidence gaps remain in the current graph?',
    },
  ],
  synthesis: [
    {
      label: 'Refine Findings',
      prompt: 'Refine the core findings section with explicit graph tension and excerpt citations',
    },
    {
      label: 'Audit Citations',
      prompt: 'Audit every claim in the synthesis report for research excerpt provenance',
    },
    {
      label: 'Check Evidence Gaps',
      prompt: 'What unclosed evidence gaps remain in the synthesis report?',
    },
  ],
};

const CUSTOM_PROJECT_STAGE_PROMPTS_EN: Record<
  StageId,
  ReadonlyArray<{ label: string; prompt: string }>
> = {
  sources: [
    {
      label: 'Discuss Study Plan',
      prompt: 'Discuss next analytical steps based on the current research excerpts',
    },
    {
      label: 'Compare Sources',
      prompt: 'Compare methods, metrics, and tensions across uploaded sources',
    },
    { label: 'Reset Excerpts', prompt: 'Reset all slice filters' },
  ],
  ontology: [
    {
      label: 'Discuss Schema',
      prompt: 'Discuss entity and relation schema design for the focused excerpts',
    },
    {
      label: 'Induce 3 Lenses',
      prompt: 'Induce candidate analytical lenses from focused slices',
    },
    {
      label: 'Compare Lenses',
      prompt: 'Compare trade-offs across the available analytical lenses',
    },
  ],
  studio: [
    {
      label: 'Discuss Findings',
      prompt: 'Discuss core graph findings, evidence gaps, and next steps',
    },
    {
      label: 'Highlight Tensions',
      prompt: 'Highlight core tensions and hypotheses in the knowledge graph',
    },
    {
      label: 'Check Evidence Gaps',
      prompt: 'What key evidence gaps remain in the current graph?',
    },
  ],
  synthesis: [
    {
      label: 'Refine Findings',
      prompt: 'Refine the core findings section with explicit graph tension and excerpt citations',
    },
    {
      label: 'Audit Citations',
      prompt: 'Audit every claim in the synthesis report for research excerpt provenance',
    },
    {
      label: 'Check Evidence Gaps',
      prompt: 'What unclosed evidence gaps remain in the synthesis report?',
    },
  ],
};

const STAGE_PLACEHOLDER_EN: Record<StageId, string> = {
  sources: 'Discuss study plans, compare sources, or filter research excerpts…',
  ontology: 'Discuss ontology schemas, induce or switch lenses, or add entity types…',
  studio: 'Explore findings, organize relations, highlight tensions, or draft a brief…',
  synthesis: 'Refine report sections, audit excerpt citations, or rewrite the synthesis…',
};

const STAGE_NEXT_STEPS_ZH: Record<
  StageId,
  ReadonlyArray<{ label: string; prompt: string }>
> = {
  sources: [
    {
      label: '添加 R-04 继电箱巡检照片补齐硬件线索',
      prompt: '将 R-04 继电箱巡检照片加入本次调查',
    },
    {
      label: '对照聚焦摘录归纳 02 本体研究透镜',
      prompt: '从聚焦切片归纳研究透镜',
    },
  ],
  ontology: [
    {
      label: '补充社区信任维度以完善治理视角',
      prompt: '补充关注社区信任维度的新分析视角',
    },
    {
      label: '进入 03 知识图谱审查跨源实体关系',
      prompt: '在知识图谱中高亮核心张力与待查假设',
    },
  ],
  studio: [
    {
      label: '核查工单 #WO-612 结单与现场实测张力',
      prompt: '在知识图谱中高亮核心张力与待查假设',
    },
    {
      label: '生成按时间顺序排列的事件时间线简报',
      prompt: '基于当前知识图谱生成事件时间线',
    },
  ],
  synthesis: [
    {
      label: '核验每段论点的研究摘录溯源',
      prompt: '审计当前综合报告每段论点是否具备充分的研究摘录支撑',
    },
    {
      label: '生成时间线版本对照验证因果链条',
      prompt: '基于当前知识图谱生成按时间顺序排列的事件时间线报告',
    },
  ],
};

const STAGE_NEXT_STEPS_EN: Record<
  StageId,
  ReadonlyArray<{ label: string; prompt: string }>
> = {
  sources: [
    {
      label: 'Add R-04 relay cabinet photo to cover hardware gaps',
      prompt: 'Ingest the R-04 Relay Cabinet inspection photo into this study',
    },
    {
      label: 'Induce Stage 02 analytical lenses from focused excerpts',
      prompt: 'Induce analytical lenses from focused slices',
    },
  ],
  ontology: [
    {
      label: 'Add a community trust entity dimension to the schema',
      prompt: 'Add a community trust entity dimension to the ontology',
    },
    {
      label: 'Inspect cross-source tensions in Stage 03 Knowledge Graph',
      prompt: 'Highlight core tensions and hypotheses in the knowledge graph',
    },
  ],
  studio: [
    {
      label: 'Audit #WO-612 closure vs. field blackout tensions',
      prompt: 'Highlight core tensions and hypotheses in the knowledge graph',
    },
    {
      label: 'Generate a chronological evidence timeline brief',
      prompt: 'Generate a chronological timeline from the knowledge graph',
    },
  ],
  synthesis: [
    {
      label: 'Audit research excerpt citations across all sections',
      prompt: 'Audit every claim in the synthesis report for research excerpt provenance',
    },
    {
      label: 'Generate a chronological timeline synthesis version',
      prompt: 'Generate a chronological synthesis timeline version from the graph',
    },
  ],
};

function isSuppressedSparkleAction(act: AgentActionChip): boolean {
  if (act.actionType === 'open_model_setup') return true;
  const label = (act.label ?? '').trim();
  if (!label) return true;
  if (/✨/.test(label)) return true;
  if (/^draft\s+(contradictions|design)\s+(memo|brief)$/i.test(label)) return true;
  return false;
}

export const MATRIX_CALM_HEX = '#5282D1';
export const MATRIX_CREST_HEX = '#1871FF';
export const MATRIX_CUTOUT_HEX = '#EEF7FF';

const MATRIX_WAVE_COLS = 98;
const MATRIX_WAVE_ROWS = 9;
const MATRIX_WAVE_CELL = 10;
const MATRIX_WAVE_T_MIN = 1.50;
const MATRIX_WAVE_T_MAX = 5.60;
const MATRIX_WAVE_INITIAL_CX = 32;
const MATRIX_WAVE_MIN_CX = -16;
const MATRIX_WAVE_MAX_CX = 114;
const MATRIX_WAVE_SPEED_COLS_PER_SEC = 44;

export function lerpMatrixWaveHex(u: number, isDark = false): string {
  const uc = Math.max(0, Math.min(1, Number.isFinite(u) ? u : 0));
  const t = Math.min(1, Math.pow(uc, 1.15));
  const [r0, g0, b0] = isDark ? [0x3b, 0x6f, 0xd4] : [0x52, 0x82, 0xd1];
  const [r1, g1, b1] = isDark ? [0x3b, 0x7b, 0xf2] : [0x18, 0x71, 0xff];
  const r = Math.round(r0 + (r1 - r0) * t);
  const g = Math.round(g0 + (g1 - g0) * t);
  const b = Math.round(b0 + (b1 - b0) * t);
  const toHex = (n: number) => n.toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function computeMatrixWaveCell(u: number, isDark = false): {
  side: number;
  offset: number;
  rx: number;
  color: string;
} {
  const uc = Math.max(0, Math.min(1, Number.isFinite(u) ? u : 0));
  const thickness =
    MATRIX_WAVE_T_MIN +
    Math.pow(uc, 1.7) * (MATRIX_WAVE_T_MAX - MATRIX_WAVE_T_MIN);
  const side = Number((MATRIX_WAVE_CELL - thickness).toFixed(3));
  const offset = Number(((MATRIX_WAVE_CELL - side) / 2).toFixed(3));
  const rx = Number(Math.min(1.05, side * 0.24).toFixed(3));
  const color = lerpMatrixWaveHex(uc, isDark);
  return { side, offset, rx, color };
}

function computeColumnWaveActivation(col: number, cx: number): number {
  const dx = col - cx;
  return Math.exp(-(dx * dx) / (2 * 9.5 * 9.5));
}

function computeCellWaveActivation(
  col: number,
  row: number,
  cx: number,
): number {
  const dx = col - cx;
  const crestRow = 4 + Math.sin(dx * 0.22) * 1.55;
  const dy = row - crestRow;
  return Math.exp(-((dx * dx) / (2 * 9.5 * 9.5) + (dy * dy) / (2 * 4.6 * 4.6)));
}

const MatrixWaveSvg = React.memo(
  function MatrixWaveSvg({
    colRefs,
    cellRefs,
    isDark,
  }: {
    colRefs: React.MutableRefObject<Array<SVGRectElement | null>>;
    cellRefs: React.MutableRefObject<Array<SVGRectElement | null>>;
    isDark: boolean;
  }) {
    const columns: React.ReactNode[] = [];
    const cutouts: React.ReactNode[] = [];
    const cutoutHex = isDark
      ? WORKBENCH_TOKENS_DARK.matrixCutout
      : MATRIX_CUTOUT_HEX;
    const calmHex = isDark ? WORKBENCH_TOKENS_DARK.matrixCalm : MATRIX_CALM_HEX;

    for (let c = 0; c < MATRIX_WAVE_COLS; c += 1) {
      const uCol = computeColumnWaveActivation(c, MATRIX_WAVE_INITIAL_CX);
      columns.push(
        <rect
          key={`col-${c}`}
          ref={(el) => {
            colRefs.current[c] = el;
          }}
          x={c * MATRIX_WAVE_CELL}
          y={0}
          width={10.18}
          height={MATRIX_WAVE_ROWS * MATRIX_WAVE_CELL}
          fill={lerpMatrixWaveHex(uCol, isDark)}
        />,
      );

      for (let r = 0; r < MATRIX_WAVE_ROWS; r += 1) {
        const uCell = computeCellWaveActivation(c, r, MATRIX_WAVE_INITIAL_CX);
        const cell = computeMatrixWaveCell(uCell, isDark);
        const idx = c * MATRIX_WAVE_ROWS + r;
        cutouts.push(
          <rect
            key={`cell-${c}-${r}`}
            ref={(el) => {
              cellRefs.current[idx] = el;
            }}
            x={Number((c * MATRIX_WAVE_CELL + cell.offset).toFixed(3))}
            y={Number((r * MATRIX_WAVE_CELL + cell.offset).toFixed(3))}
            width={cell.side}
            height={cell.side}
            rx={cell.rx}
            fill={cutoutHex}
          />,
        );
      }
    }

    return (
      <svg
        viewBox="6 6 960 72"
        preserveAspectRatio="xMidYMid slice"
        shapeRendering="geometricPrecision"
        className="w-full h-full block"
        aria-hidden="true"
      >
        <rect
          x={0}
          y={0}
          width={MATRIX_WAVE_COLS * MATRIX_WAVE_CELL}
          height={MATRIX_WAVE_ROWS * MATRIX_WAVE_CELL}
          fill={calmHex}
        />
        {columns}
        {cutouts}
      </svg>
    );
  },
  (prev, next) => prev.isDark === next.isDark,
);

/**
 * Slender 18px Micro-Grid Wave Strip (98x9 lattice with rounded adaptive cutouts).
 * Rendered ONLY when `workingState !== null`; strictly 0 matrix DOM nodes during idle or empty states.
 */
function SidekickMatrixRipple({ paused }: { paused: boolean }) {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === 'dark';
  const colRefs = useRef<Array<SVGRectElement | null>>(
    new Array(MATRIX_WAVE_COLS).fill(null),
  );
  const cellRefs = useRef<Array<SVGRectElement | null>>(
    new Array(MATRIX_WAVE_COLS * MATRIX_WAVE_ROWS).fill(null),
  );
  const cxRef = useRef<number>(MATRIX_WAVE_INITIAL_CX);
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);

  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return undefined;
    }
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    setPrefersReducedMotion(mql.matches);
    const onChange = (event: MediaQueryListEvent) => {
      setPrefersReducedMotion(event.matches);
    };
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    return undefined;
  }, []);

  useEffect(() => {
    if (paused || prefersReducedMotion) {
      return undefined;
    }
    if (
      typeof window === 'undefined' ||
      typeof window.requestAnimationFrame !== 'function'
    ) {
      return undefined;
    }

    let rafId = 0;
    let lastTime: number | null = null;

    const applyFrame = (cx: number) => {
      for (let c = 0; c < MATRIX_WAVE_COLS; c += 1) {
        const colEl = colRefs.current[c];
        if (colEl) {
          const uCol = computeColumnWaveActivation(c, cx);
          colEl.setAttribute('fill', lerpMatrixWaveHex(uCol, isDark));
        }
        for (let r = 0; r < MATRIX_WAVE_ROWS; r += 1) {
          const cellEl = cellRefs.current[c * MATRIX_WAVE_ROWS + r];
          if (!cellEl) continue;
          const uCell = computeCellWaveActivation(c, r, cx);
          const cell = computeMatrixWaveCell(uCell, isDark);
          cellEl.setAttribute(
            'x',
            String(Number((c * MATRIX_WAVE_CELL + cell.offset).toFixed(3))),
          );
          cellEl.setAttribute(
            'y',
            String(Number((r * MATRIX_WAVE_CELL + cell.offset).toFixed(3))),
          );
          cellEl.setAttribute('width', String(cell.side));
          cellEl.setAttribute('height', String(cell.side));
          cellEl.setAttribute('rx', String(cell.rx));
        }
      }
    };

    const tick = (timestamp: number) => {
      if (lastTime === null) {
        lastTime = timestamp;
      }
      const dtSec = Math.min(0.1, Math.max(0, (timestamp - lastTime) / 1000));
      lastTime = timestamp;

      let nextCx = cxRef.current + dtSec * MATRIX_WAVE_SPEED_COLS_PER_SEC;
      if (nextCx > MATRIX_WAVE_MAX_CX) {
        nextCx = MATRIX_WAVE_MIN_CX + (nextCx - MATRIX_WAVE_MAX_CX);
      }
      cxRef.current = nextCx;
      applyFrame(nextCx);
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [paused, prefersReducedMotion, isDark]);

  const cutoutHex = isDark
    ? WORKBENCH_TOKENS_DARK.matrixCutout
    : MATRIX_CUTOUT_HEX;

  return (
    <div
      data-testid="sidekick-matrix-ripple"
      style={{
        height: '18px',
        background: cutoutHex,
        borderBottom: 'none',
        overflow: 'hidden',
      }}
      className="w-full h-[18px] bg-[var(--accent-tint)] overflow-hidden shrink-0"
    >
      <MatrixWaveSvg colRefs={colRefs} cellRefs={cellRefs} isDark={isDark} />
    </div>
  );
}

/**
 * Exact 242x46px Sidekick Thinking Indicator Card:
 * Top 18px micro-grid wave strip + Bottom 26px single-line caption with 16x16px circular pause/resume button.
 */
function SidekickThinkingWaveCard({
  workingState,
  engineCompactLabel,
  isEn,
}: {
  workingState: AgentWorkingState;
  engineCompactLabel: string;
  isEn: boolean;
}) {
  const [paused, setPaused] = useState(false);
  const statusTitle =
    workingState.steps[workingState.activeStepIdx] ??
    (isEn ? 'Thinking…' : '正在推理…');

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="sidekick-working-card"
      style={{ width: '242px', maxWidth: '78%', height: '46px' }}
      className="self-start shrink-0 box-border rounded-[8px] border border-[var(--border)] bg-[var(--surface)] shadow-none overflow-hidden flex flex-col"
    >
      {workingState.activeSkill && (
        <span className="sr-only">{workingState.activeSkill}</span>
      )}
      <SidekickMatrixRipple paused={paused} />
      <div
        style={{ height: '26px', padding: '0 7px 0 9px' }}
        className="w-full h-[26px] bg-[var(--surface)] flex items-center justify-between gap-1.5 shrink-0"
      >
        <div className="flex items-center gap-1 min-w-0 flex-1">
          <span className="text-[11.5px] font-semibold text-[var(--ink)] truncate">
            {statusTitle}
          </span>
          <span className="text-[10.5px] text-[var(--ink-secondary)] shrink-0 max-w-[82px] truncate">
            · {engineCompactLabel}
          </span>
        </div>
        <button
          type="button"
          data-testid="sidekick-matrix-pause-btn"
          aria-pressed={paused}
          aria-label={
            paused
              ? isEn
                ? 'Resume wave animation'
                : '恢复波形动画'
              : isEn
                ? 'Pause wave animation'
                : '暂停波形动画'
          }
          title={
            paused
              ? isEn
                ? 'Resume'
                : '恢复'
              : isEn
                ? 'Pause'
                : '暂停'
          }
          onClick={() => setPaused((p) => !p)}
          style={{ width: '16px', height: '16px' }}
          className="w-[16px] h-[16px] rounded-[4px] bg-[var(--subtle)] hover:bg-[var(--accent-tint)] border border-[var(--border)] hover:border-[var(--accent-border)] text-[var(--ink-secondary)] hover:text-[var(--accent-text)] inline-flex items-center justify-center shrink-0 cursor-pointer p-0 transition-colors"
        >
          {paused ? (
            <Play className="w-2 h-2" aria-hidden="true" />
          ) : (
            <Pause className="w-2 h-2" aria-hidden="true" />
          )}
        </button>
      </div>
    </div>
  );
}

function buildArtifactFallbackMarkdown(artifact: GeneratedArtifact): string {
  if (artifact.markdownContent && artifact.markdownContent.trim().length > 0) {
    return artifact.markdownContent;
  }
  const lines: string[] = [
    `# ${artifact.title}`,
    '',
    `> ${artifact.subtitle}`,
    '',
  ];
  for (const sec of artifact.sections) {
    lines.push(`## ${sec.heading}`, '', sec.body, '');
  }
  return `${lines.join('\n').trim()}\n`;
}

export interface ActiveEngineSummary {
  compactLabel: string;
  shortLabel: string;
  fullLabel: string;
  configured: boolean;
}

export function formatActiveEngineSummary(
  modelStatus: ModelOnboardingStatus | null | undefined,
  locale: 'zh' | 'en',
): ActiveEngineSummary {
  const isEn = locale === 'en';
  if (!modelStatus) {
    return {
      compactLabel: isEn ? 'Models' : '模型',
      shortLabel: isEn ? 'Models' : '模型',
      fullLabel: isEn ? 'AI Engine & Agent Setup' : 'AI 引擎与 Agent 设置',
      configured: true,
    };
  }

  const slot = modelStatus.slots?.deep_reasoning?.configured
    ? modelStatus.slots.deep_reasoning
    : modelStatus.slots?.fast_extract?.configured
      ? modelStatus.slots.fast_extract
      : null;

  if (!modelStatus.configured || !slot) {
    return {
      compactLabel: isEn ? 'Setup AI' : '待配置',
      shortLabel: isEn ? 'Configure AI' : '配置 AI 引擎',
      fullLabel: isEn ? 'Click to configure AI engine' : '点击配置 AI 引擎',
      configured: false,
    };
  }

  const modelId = (slot.modelId ?? '').trim();
  const providerId = slot.providerId ?? '';
  const providerKind = slot.providerKind ?? '';
  const providerLabel = slot.providerLabel ?? '';

  if (providerKind === 'codex_cli' || providerId === 'prov-host-codex') {
    const suffix = modelId && modelId !== 'default' ? ` · ${modelId}` : '';
    return {
      compactLabel: 'Codex CLI',
      shortLabel: `Codex CLI${suffix}`,
      fullLabel: `OpenAI Codex CLI${suffix}`,
      configured: true,
    };
  }

  if (providerId === 'prov-host-codex-key') {
    return {
      compactLabel: 'Codex',
      shortLabel: `Codex · ${modelId || 'gpt-4o'}`,
      fullLabel: `OpenAI Codex · ${modelId || 'gpt-4o'}`,
      configured: true,
    };
  }

  if (
    providerKind === 'antigravity_acp' ||
    providerId === 'prov-host-agy' ||
    providerId === 'prov-host-agy-gemini'
  ) {
    return {
      compactLabel: 'Antigravity',
      shortLabel: `Antigravity · ${modelId || 'gemini-4-hydrogen'}`,
      fullLabel: `Google Antigravity · ${modelId || 'gemini-4-hydrogen'}`,
      configured: true,
    };
  }

  if (
    providerKind === 'pi_cli' ||
    providerId === 'cli:pi' ||
    providerId.startsWith('prov-pi-cli')
  ) {
    const localLabel = isEn ? 'Local Deploy' : '本地部署';
    const suffix = modelId && modelId !== 'default' ? ` · ${modelId}` : '';
    return {
      compactLabel: localLabel,
      shortLabel: `${localLabel}${suffix}`,
      fullLabel: `${localLabel}${suffix}`,
      configured: true,
    };
  }

  if (
    providerKind === 'claude_cli' ||
    providerId === 'prov-host-claude' ||
    /anthropic|claude/i.test(providerLabel)
  ) {
    const cleanClaude = (modelId || 'default').replace(/-\d{8}$/, '');
    const suffix = cleanClaude && cleanClaude !== 'default' ? ` · ${cleanClaude}` : '';
    return {
      compactLabel: 'Claude Code',
      shortLabel: `Claude Code${suffix}`,
      fullLabel: `Claude Code${suffix}`,
      configured: true,
    };
  }

  if (providerKind === 'dsh_cli' || providerId === 'cli:dsh') {
    const suffix = modelId && modelId !== 'default' ? ` · ${modelId}` : '';
    return {
      compactLabel: 'DeepSeek Harness',
      shortLabel: `DeepSeek Harness${suffix}`,
      fullLabel: `DeepSeek Harness${suffix}`,
      configured: true,
    };
  }

  if (
    providerId === 'prov-host-deepseek' ||
    /deepseek/i.test(providerLabel)
  ) {
    return {
      compactLabel: 'DeepSeek',
      shortLabel: `DeepSeek · ${modelId || 'deepseek-chat'}`,
      fullLabel: `DeepSeek · ${modelId || 'deepseek-chat'}`,
      configured: true,
    };
  }

  if (providerKind === 'gemini_api' || providerKind === 'vertex_adc') {
    const tag = providerKind === 'vertex_adc' ? 'Vertex AI' : 'Gemini';
    return {
      compactLabel: tag,
      shortLabel: `${tag} · ${modelId || 'gemini-3.1-flash-lite'}`,
      fullLabel: `${providerLabel || tag} · ${modelId || 'gemini-3.1-flash-lite'}`,
      configured: true,
    };
  }

  const cleanProvider = providerLabel || (isEn ? 'Custom API' : '自定义模型');
  return {
    compactLabel: cleanProvider,
    shortLabel: modelId ? `${cleanProvider} · ${modelId}` : cleanProvider,
    fullLabel: modelId ? `${cleanProvider} · ${modelId}` : cleanProvider,
    configured: true,
  };
}

function SidekickDeliverableCard({
  projectId,
  artifact,
  markdown,
  artifactHistory,
  graph,
  onTraceGraphItem,
  onOpenReportWorkbench,
  onTriggerGapAction,
  onRewriteSection,
  onExportProjectJson,
}: {
  projectId?: string;
  artifact: GeneratedArtifact;
  markdown: string;
  artifactHistory?: GeneratedArtifact[];
  onOpenReportWorkbench?: AgentRailProps['onOpenReportWorkbench'];
  graph: DerivedKnowledgeGraph;
  onTraceGraphItem: (itemId: string) => void;
  onTriggerGapAction: (gap: EvidenceGapAction) => void;
  onRewriteSection?: (
    artifact: GeneratedArtifact,
    sectionIndex: number,
    instruction: string,
  ) => void;
  onExportProjectJson?: () => void;
}) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const matchingVersions = useMemo(() => {
    const pool = (artifactHistory ?? []).filter((a) => a.kind === artifact.kind);
    const byKey = new Map<string, GeneratedArtifact>();
    for (const item of pool) {
      const key = item.id ?? `v-${item.versionNo ?? 1}-${item.title}`;
      byKey.set(key, item);
    }
    const selfKey = artifact.id ?? `v-${artifact.versionNo ?? 1}-${artifact.title}`;
    if (!byKey.has(selfKey)) {
      byKey.set(selfKey, artifact);
    }
    return Array.from(byKey.values()).sort(
      (a, b) => (a.versionNo ?? 1) - (b.versionNo ?? 1),
    );
  }, [artifact, artifactHistory]);

  const initialVerIdx = useMemo(() => {
    const idx = matchingVersions.findIndex(
      (v) =>
        (artifact.id && v.id === artifact.id) ||
        (artifact.versionNo !== undefined && v.versionNo === artifact.versionNo),
    );
    return idx >= 0 ? idx : matchingVersions.length - 1;
  }, [artifact.id, artifact.versionNo, matchingVersions]);

  const [selectedVerIdx, setSelectedVerIdx] = useState<number>(initialVerIdx);
  const [expandedIdx, setExpandedIdx] = useState<number | null>(0);
  const [copied, setCopied] = useState(false);
  const [rewriteIdx, setRewriteIdx] = useState<number | null>(null);
  const [rewriteDraft, setRewriteDraft] = useState('');
  const [entitiesExpanded, setEntitiesExpanded] = useState(false);

  useEffect(() => {
    setSelectedVerIdx(initialVerIdx);
  }, [initialVerIdx]);

  const activeArtifact = matchingVersions[selectedVerIdx] ?? artifact;

  useEffect(() => {
    setEntitiesExpanded(false);
  }, [activeArtifact.id, selectedVerIdx]);

  const { uniqueCitedNodes, uniqueCitedEdges } = useMemo(() => {
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    const edgeById = new Map(graph.edges.map((e) => [e.id, e]));
    const seenNodeIds = new Set<string>();
    const seenEdgeIds = new Set<string>();
    const nodes: DerivedKnowledgeGraph['nodes'] = [];
    const edges: DerivedKnowledgeGraph['edges'] = [];
    for (const sec of activeArtifact.sections) {
      for (const nid of sec.citedNodeIds) {
        if (seenNodeIds.has(nid)) continue;
        const resolved = nodeById.get(nid);
        if (resolved) {
          seenNodeIds.add(nid);
          nodes.push(resolved);
        }
      }
      for (const eid of sec.citedEdgeIds) {
        if (seenEdgeIds.has(eid)) continue;
        const resolved = edgeById.get(eid);
        if (resolved) {
          seenEdgeIds.add(eid);
          edges.push(resolved);
        }
      }
    }
    return { uniqueCitedNodes: nodes, uniqueCitedEdges: edges };
  }, [activeArtifact.sections, graph.edges, graph.nodes]);
  const activeMarkdown =
    activeArtifact === artifact
      ? markdown || buildArtifactFallbackMarkdown(activeArtifact)
      : buildArtifactFallbackMarkdown(activeArtifact);

  const versionNo = activeArtifact.versionNo ?? selectedVerIdx + 1;
  const slug =
    (activeArtifact.title || 'fieldnotes-brief')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'fieldnotes-brief';
  const downloadFilename = `${slug}-v${versionNo}.md`;
  const serverMarkdownUrl =
    projectId && activeArtifact.id
      ? getArtifactMarkdownUrl(projectId, activeArtifact.id)
      : null;

  const handleCopy = async () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(activeMarkdown);
      } catch {
        // Ignore clipboard permission errors in sandboxed iframes
      }
    }
    setCopied(true);
    if (typeof window !== 'undefined') {
      window.setTimeout(() => setCopied(false), 1600);
    }
  };

  const handleDownload = async () => {
    await downloadArtifactMarkdown(
      projectId ?? '',
      activeArtifact.id,
      activeMarkdown,
      downloadFilename,
    );
  };

  const handleRewriteSubmit = (e: React.FormEvent, secIdx: number) => {
    e.preventDefault();
    const clean = rewriteDraft.trim();
    if (!clean) return;
    onRewriteSection?.(activeArtifact, secIdx, clean);
    setRewriteDraft('');
    setRewriteIdx(null);
  };

  return (
    <div
      data-testid="sidekick-deliverable-card"
      className="mt-2 rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-3 space-y-2.5 text-[var(--ink)]"
    >
      {onOpenReportWorkbench && (
        <button
          type="button"
          onClick={() => onOpenReportWorkbench(activeArtifact.id)}
          className="w-full h-[30px] px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--accent-text)] inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
        >
          <FileText className="w-3.5 h-3.5" aria-hidden="true" />
          <span>
            {isEn
              ? 'Open in Widescreen Report Workbench'
              : '在宽屏综合报告工作台查看'}
          </span>
        </button>
      )}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[13px] font-semibold leading-snug text-[var(--ink)]">
              {activeArtifact.title}
            </h3>

            {matchingVersions.length > 1 ? (
              <div
                role="group"
                aria-label={isEn ? 'Deliverable versions' : '研究产物版本'}
                data-testid="deliverable-version-switcher"
                className="inline-flex items-center gap-0.5 p-0.5 rounded-[6px] bg-[var(--subtle)] border border-[var(--border)]"
              >
                {matchingVersions.map((ver, idx) => {
                  const vNum = ver.versionNo ?? idx + 1;
                  const active = idx === selectedVerIdx;
                  return (
                    <button
                      key={ver.id ?? `v-${vNum}`}
                      type="button"
                      aria-pressed={active}
                      data-testid={`deliverable-version-v${vNum}`}
                      onClick={() => setSelectedVerIdx(idx)}
                      className={`px-2 py-0.5 rounded-[4px] border text-[10.5px] tabular-nums cursor-pointer transition-colors ${
                        active
                          ? 'bg-[var(--accent-tint)] border-[var(--accent-border)] font-semibold text-[var(--accent-text)]'
                          : 'border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink)]'
                      }`}
                    >
                      v{vNum}
                    </button>
                  );
                })}
              </div>
            ) : (
              <span className="px-2 py-0.5 rounded-[4px] bg-[var(--subtle)] text-[10.5px] font-medium text-[var(--ink-secondary)] tabular-nums">
                v{versionNo}
              </span>
            )}
          </div>

          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[4px] bg-[var(--success-tint)] text-[var(--success-text)] text-[11px] font-medium">
            <ShieldCheck className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span>
              {isEn
                ? `Grounded in ${activeArtifact.groundedEdgeCount} relations · ${activeArtifact.groundedNodeCount} entities`
                : `基于 ${activeArtifact.groundedEdgeCount} 条关联 · ${activeArtifact.groundedNodeCount} 个实体溯源`}
            </span>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="min-h-[26px] px-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--ink-body)] inline-flex items-center gap-1 cursor-pointer transition-colors"
          >
            {copied ? (
              <Check className="w-3 h-3 text-[var(--success-text)]" aria-hidden="true" />
            ) : (
              <Copy
                className="w-3 h-3 text-[var(--ink-secondary)]"
                aria-hidden="true"
              />
            )}
            <span>
              {copied
                ? isEn
                  ? 'Copied'
                  : '已复制'
                : isEn
                  ? 'Copy MD'
                  : '复制 MD'}
            </span>
          </button>

          {serverMarkdownUrl ? (
            <a
              href={serverMarkdownUrl}
              download={downloadFilename}
              data-testid="deliverable-download-md"
              onClick={(e) => {
                e.preventDefault();
                void handleDownload();
              }}
              aria-label={isEn ? 'Download Markdown' : '下载 Markdown'}
              title={
                isEn
                  ? 'Download grounded Markdown'
                  : '下载带溯源的 Markdown'
              }
              className="min-h-[26px] px-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer transition-colors"
            >
              <Download className="w-3 h-3" aria-hidden="true" />
              <span>MD</span>
            </a>
          ) : (
            <button
              type="button"
              data-testid="deliverable-download-md"
              onClick={() => void handleDownload()}
              aria-label={isEn ? 'Download Markdown' : '下载 Markdown'}
              title={isEn ? 'Download Markdown' : '下载 Markdown'}
              className="min-h-[26px] px-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer transition-colors"
            >
              <Download className="w-3 h-3" aria-hidden="true" />
              <span>MD</span>
            </button>
          )}

          {onExportProjectJson && (
            <button
              type="button"
              data-testid="deliverable-export-json"
              onClick={onExportProjectJson}
              title={
                isEn
                  ? 'Export full project JSON backup'
                  : '导出完整项目 JSON 备份'
              }
              className="min-h-[26px] px-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer transition-colors"
            >
              <FileJson className="w-3 h-3" aria-hidden="true" />
              <span>JSON</span>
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
                  type="button"
                  aria-expanded={isExp}
                  onClick={() => setExpandedIdx(isExp ? null : idx)}
                  className="flex-1 min-w-0 text-left flex items-start justify-between gap-2 cursor-pointer group"
                >
                  <div className="min-w-0 space-y-0.5">
                    <p className="text-[12px] font-semibold text-[var(--ink)] group-hover:text-[var(--accent-text)]">
                      {sec.heading}
                    </p>
                    <p
                      className={`text-[11.5px] text-[var(--ink-secondary)] leading-snug ${
                        !isExp ? 'line-clamp-2' : ''
                      }`}
                    >
                      {sec.takeaway}
                    </p>
                  </div>
                  {isExp ? (
                    <ChevronUp
                      className="w-3.5 h-3.5 text-[var(--ink-secondary)] shrink-0 mt-0.5"
                      aria-hidden="true"
                    />
                  ) : (
                    <ChevronDown
                      className="w-3.5 h-3.5 text-[var(--ink-secondary)] shrink-0 mt-0.5"
                      aria-hidden="true"
                    />
                  )}
                </button>

                {onRewriteSection && (
                  <button
                    type="button"
                    data-testid={`rewrite-section-btn-${idx}`}
                    onClick={() => {
                      setRewriteIdx(isRewriting ? null : idx);
                      setRewriteDraft('');
                    }}
                    title={isEn ? 'Rewrite this section inline' : '行内改写此章节'}
                    className="min-h-[22px] px-2 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[10.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] inline-flex items-center gap-1 shrink-0 cursor-pointer transition-colors"
                  >
                    <Edit3 className="w-2.5 h-2.5" aria-hidden="true" />
                    <span>{isEn ? 'Rewrite' : '改写'}</span>
                  </button>
                )}
              </div>

              <div className="fn-accordion" data-open={isExp ? 'true' : 'false'}>
                <div className="fn-accordion-inner">
                  <p className="pt-1.5 border-t border-[var(--border-subtle)] text-[12px] leading-relaxed text-[var(--ink-body)]">
                    {sec.body}
                  </p>
                </div>
              </div>

              {isRewriting && (
                <form
                  onSubmit={(e) => handleRewriteSubmit(e, idx)}
                  className="pt-1.5 flex items-center gap-1.5"
                >
                  <input
                    type="text"
                    value={rewriteDraft}
                    onChange={(e) => setRewriteDraft(e.target.value)}
                    placeholder={
                      isEn
                        ? `Rewrite instruction for "${sec.heading}" (e.g. emphasize hardware fault root cause)…`
                        : `针对「${sec.heading}」的改写要求（如：强化硬件故障根因分析）…`
                    }
                    aria-label={
                      isEn
                        ? `Rewrite instruction for ${sec.heading}`
                        : `改写「${sec.heading}」的要求`
                    }
                    className="flex-1 min-w-0 h-7 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="submit"
                    disabled={!rewriteDraft.trim()}
                    className="min-h-[28px] px-2.5 rounded-[6px] border border-[var(--accent-border)] bg-[var(--accent-tint)] hover:bg-[var(--accent-border)] disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[var(--accent-text)] text-[11px] font-semibold cursor-pointer transition-colors"
                  >
                    {isEn ? 'Apply' : '应用'}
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
                ? isEn
                  ? `Grounded entities · ${uniqueCitedNodes.length}`
                  : `关联实体 · ${uniqueCitedNodes.length} 个`
                : isEn
                  ? `Grounded relations · ${uniqueCitedEdges.length}`
                  : `关联关系 · ${uniqueCitedEdges.length} 条`}
            </span>
            <button
              type="button"
              data-testid="deliverable-entities-toggle"
              aria-expanded={entitiesExpanded}
              onClick={() => setEntitiesExpanded((v) => !v)}
              className="text-[11px] font-medium text-[var(--accent-text)] hover:underline shrink-0 cursor-pointer"
            >
              {entitiesExpanded
                ? isEn
                  ? 'Collapse ▴'
                  : '收起 ▴'
                : isEn
                  ? 'Expand ▾'
                  : '展开 ▾'}
            </button>
          </div>

          {entitiesExpanded && (
            <div
              data-testid="deliverable-entities-list"
              className="mt-1.5 max-h-[148px] overflow-y-auto fn-scroll space-y-1 pr-0.5"
            >
              {uniqueCitedNodes.map((node) => (
                <button
                  key={node.id}
                  type="button"
                  data-testid="deliverable-entity-chip"
                  title={node.name}
                  onClick={() => onTraceGraphItem(node.id)}
                  className="block shrink-0 min-h-[26px] leading-[1.35] w-full text-left truncate px-2 py-1 rounded-[5px] bg-[var(--surface)] border border-[var(--border)] hover:border-[var(--border-hover)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--ink-body)] cursor-pointer transition-colors"
                >
                  {node.name}
                </button>
              ))}
              {uniqueCitedEdges.map((edge) => (
                <button
                  key={edge.id}
                  type="button"
                  data-testid="deliverable-relation-chip"
                  title={edge.relationLabel}
                  onClick={() => onTraceGraphItem(edge.id)}
                  className="block shrink-0 min-h-[26px] leading-[1.35] w-full text-left truncate px-2 py-1 rounded-[5px] bg-[var(--subtle)] border border-[var(--border)] hover:border-[var(--accent)] text-[11px] font-medium text-[var(--accent-text)] cursor-pointer transition-colors"
                >
                  {edge.relationLabel}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {activeArtifact.evidenceGaps.length > 0 && (
        <div className="pt-1 space-y-0.5">
          <span className="block text-[11.5px] font-semibold text-[var(--ink-secondary)] pb-1 border-b border-[var(--border-subtle)]">
            {isEn ? 'Next Steps' : '下一步建议'}
          </span>
          {activeArtifact.evidenceGaps.slice(0, 3).map((gap) => (
            <button
              key={gap.id}
              type="button"
              title={gap.detail}
              onClick={() => onTriggerGapAction(gap)}
              className="w-full text-left py-1.5 px-1 border-b border-[var(--border-subtle)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink-body)] hover:text-[var(--ink)] flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <span aria-hidden="true" className="text-[var(--ink-secondary)] shrink-0">
                →
              </span>
              <span className="truncate">{gap.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Collapsible Fixed Right Sidekick Dock:
 * Seamless #FAFAFB Sheet & Biro rail beside the main workspace (`flex-1 min-w-0`),
 * keeping all engine configuration in TopNav's unified Settings modal.
 */
export function AgentRail({
  projectId,
  isCase04Seed,
  stage,
  contextLabel,
  messages,
  graph,
  open,
  workingState,
  recentPageUpdate,
  artifactHistory,
  modelStatus = null,
  modelSetupOpen,
  setupRequiredSlot = null,
  prefillDraft = null,
  onOpenReportWorkbench,
  onOpenPluginConnect,
  onCloseModelSetup,
  onModelStatusUpdated,
  onRewriteArtifactSection,
  onExportProjectJson,
  onToggleOpen,
  onSendMessage,
  onTriggerAction,
  onTraceGraphItem,
  onTriggerGapAction,
}: AgentRailProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const [draft, setDraft] = useState('');
  const [contextExpanded, setContextExpanded] = useState(false);
  const dockRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const latestSetupMsgIdx = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.modelSetupCard) {
        return i;
      }
    }
    return -1;
  }, [messages]);

  const isSetupCardVisible =
    modelSetupOpen !== undefined ? modelSetupOpen : latestSetupMsgIdx !== -1;
  const threadOpen = open || isSetupCardVisible || Boolean(workingState);
  const isExpanded = threadOpen;

  useEffect(() => {
    if (!prefillDraft?.text) return;
    setDraft(prefillDraft.text);
    if (!open) onToggleOpen(true);
    if (typeof window !== 'undefined') {
      window.setTimeout(() => {
        textareaRef.current?.focus();
      }, 60);
    }
  }, [prefillDraft?.id, prefillDraft?.text]);

  useEffect(() => {
    if (threadOpen && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [
    messages.length,
    workingState?.activeStepIdx,
    workingState?.prompt,
    workingState?.streamingText,
    threadOpen,
    isSetupCardVisible,
  ]);

  const handleExpandDock = () => {
    onToggleOpen(true);
    if (typeof window !== 'undefined') {
      window.setTimeout(() => {
        textareaRef.current?.focus();
      }, 60);
    }
  };

  const handleMinimizeDock = () => {
    if (isSetupCardVisible) {
      onCloseModelSetup?.();
    }
    if (open) onToggleOpen(false);
  };

  const submitDraft = () => {
    const clean = draft.trim();
    if (!clean || workingState) return;
    if (!open) onToggleOpen(true);
    onSendMessage(clean);
    setDraft('');
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    submitDraft();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' && (!e.shiftKey || e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submitDraft();
    }
  };

  const handleFallbackSectionRewrite = (
    art: GeneratedArtifact,
    secIdx: number,
    instruction: string,
  ) => {
    if (onRewriteArtifactSection) {
      onRewriteArtifactSection(art, secIdx, instruction);
      return;
    }
    const secTitle =
      art.sections[secIdx]?.heading ??
      (isEn ? `Section ${secIdx + 1}` : `第 ${secIdx + 1} 节`);
    onSendMessage(
      isEn
        ? `Rewrite section "${secTitle}" of "${art.title}": ${instruction}`
        : `改写「${art.title}」的「${secTitle}」章节：${instruction}`,
    );
  };

  const userTurnCount = messages.filter((m) => m.role === 'user').length;
  const quickPrompts = (
    isEn
      ? isCase04Seed === false
        ? CUSTOM_PROJECT_STAGE_PROMPTS_EN[stage]
        : STAGE_PROMPTS_EN[stage]
      : isCase04Seed === false
        ? CUSTOM_PROJECT_STAGE_PROMPTS[stage]
        : STAGE_PROMPTS[stage]
  ).slice(0, 3);
  const engineSummary = useMemo(
    () => formatActiveEngineSummary(modelStatus, locale),
    [modelStatus, locale],
  );
  const stageMeta = getStagesForLocale(locale).find((s) => s.id === stage);
  const headerStageLabel = stageMeta
    ? `${stageMeta.step} ${stageMeta.label}`
    : contextLabel;

  const hasMessageNextSteps = useMemo(
    () =>
      messages.some((m) => {
        const validActions = (m.actions ?? []).filter(
          (a) => !isSuppressedSparkleAction(a),
        );
        return validActions.length > 0 || Boolean(m.artifact?.evidenceGaps?.length);
      }),
    [messages],
  );
  const nextStepSuggestions = isEn
    ? STAGE_NEXT_STEPS_EN[stage]
    : STAGE_NEXT_STEPS_ZH[stage];
  const visibleAnchors = contextExpanded ? graph.nodes : graph.nodes.slice(0, 4);

  return (
    <aside
      aria-label={isEn ? 'Sidekick command and thread bar' : 'Sidekick 指令与对话栏'}
      data-testid="sidekick-right-dock"
      className={
        isExpanded
          ? 'fixed inset-y-[52px] right-0 z-40 w-[min(340px,100vw)] lg:static lg:inset-auto lg:z-auto lg:w-[300px] xl:w-[336px] shrink-0 h-[calc(100dvh-52px)] lg:h-full flex flex-col'
          : 'hidden lg:flex lg:w-[44px] shrink-0 h-full flex-col'
      }
    >
      <div
        ref={dockRef}
        className="fn-dock-shell lg-dock w-full h-full flex flex-col bg-[var(--rail-bg)] border-l border-[var(--border)] rounded-none overflow-hidden"
      >
        {!isExpanded ? (
          /* Slim Collapsed Right Rail */
          <div className="flex flex-col items-center py-3 px-1.5 gap-3 h-full">
            <button
              type="button"
              onClick={handleExpandDock}
              aria-label={isEn ? 'Expand Sidekick composer' : '展开 Sidekick 输入栏'}
              title={isEn ? 'Expand Sidekick Dock' : '展开右侧 Sidekick 栏'}
              className="h-8 w-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] inline-flex items-center justify-center text-[var(--ink)] cursor-pointer transition-colors"
            >
              <PanelRightOpen className="w-4 h-4" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={handleExpandDock}
              aria-label={isEn ? 'Expand Sidekick thread' : '展开 Sidekick 对话记录'}
              className="flex flex-col items-center gap-1.5 py-2 px-0.5 rounded-[6px] hover:bg-[var(--subtle-hover)] text-[var(--ink-secondary)] hover:text-[var(--ink)] transition-colors cursor-pointer"
            >
              <span className="[writing-mode:vertical-rl] text-[11.5px] font-medium tracking-wider">
                Sidekick
              </span>
              {userTurnCount > 0 && (
                <span
                  data-testid="sidekick-collapsed-count-badge"
                  className="px-1 py-0.5 rounded-[4px] border border-[var(--accent-border)] bg-[var(--accent-tint)] text-[10.5px] leading-none whitespace-nowrap font-semibold text-[var(--accent-text)] tabular-nums"
                >
                  {messages.length}
                </span>
              )}
            </button>
          </div>
        ) : (
          /* Expanded Seamless Right Sidekick Dock */
          <div className="fn-reveal flex flex-col h-full min-h-0">
            {/* Dock Header: ONLY Sidekick · 0X 阶段名 + collapse button (plus SR-only test invariant) */}
            <div className="px-3.5 h-[44px] border-b border-[var(--border)] bg-[var(--rail-bg)] flex items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[13px] font-semibold text-[var(--ink)] shrink-0">
                  Sidekick
                </span>
                <span className="text-[12px] text-[var(--ink-secondary)] truncate">
                  · {headerStageLabel}
                </span>
                {modelStatus && engineSummary.configured && (
                  <span data-testid="sidekick-active-model-badge" className="sr-only">
                    {engineSummary.shortLabel}
                  </span>
                )}
              </div>

              <button
                type="button"
                data-testid="sidekick-collapse-btn"
                onClick={handleMinimizeDock}
                aria-label={isEn ? 'Minimize Sidekick' : '收起 Sidekick'}
                title={isEn ? 'Collapse Sidekick Dock' : '收起右侧 Sidekick 栏'}
                className="h-[26px] w-[26px] rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[var(--ink-secondary)] hover:text-[var(--ink)] inline-flex items-center justify-center cursor-pointer shrink-0 transition-colors"
              >
                <PanelRightClose className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>

            {recentPageUpdate && (
              <div className="px-3.5 py-1.5 border-b border-[var(--border)] bg-[var(--success-tint)] text-[var(--success-text)] text-[12px] font-medium flex items-start gap-1.5 shrink-0">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                <span
                  className="min-w-0 flex-1 whitespace-normal break-words leading-snug"
                  title={recentPageUpdate.summary}
                >
                  {recentPageUpdate.summary}
                </span>
              </div>
            )}

            {/* Thread Accordion (retains .fn-dock-shell > .fn-reveal > .fn-accordion[data-open="true"] contract) */}
            <div
              className="fn-accordion flex-1 min-h-0 flex flex-col"
              data-open={threadOpen ? 'true' : 'false'}
            >
              <div className="fn-accordion-inner flex-1 min-h-0 flex flex-col">
                {/* Pinned Collapsible Context Anchors */}
                {graph.nodes.length > 0 && (
                  <div
                    data-testid="sidekick-context-anchors"
                    className="px-3 py-2 border-b border-[var(--border)] bg-[var(--rail-bg)] space-y-1.5 shrink-0"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11.5px] font-semibold text-[var(--ink-secondary)]">
                        {isEn
                          ? `Context Anchors · ${graph.nodes.length} ${graph.nodes.length === 1 ? 'entity' : 'entities'}`
                          : `上下文锚点 · ${graph.nodes.length} 个实体`}
                      </span>
                      {graph.nodes.length > 4 && (
                        <button
                          type="button"
                          data-testid="sidekick-context-toggle"
                          aria-expanded={contextExpanded}
                          onClick={() => setContextExpanded((prev) => !prev)}
                          className="text-[11px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer shrink-0 whitespace-nowrap"
                        >
                          {contextExpanded
                            ? isEn
                              ? 'Collapse ▴'
                              : '收起 ▴'
                            : isEn
                              ? 'Show all ▾'
                              : '展开全部 ▾'}
                        </button>
                      )}
                    </div>
                    <div
                      className={`flex flex-wrap items-center justify-start gap-1.5 ${
                        contextExpanded ? 'max-h-[156px] overflow-y-auto fn-scroll pr-0.5' : ''
                      }`}
                    >
                      {visibleAnchors.map((node) => (
                        <button
                          key={node.id}
                          type="button"
                          onClick={() => onTraceGraphItem(node.id)}
                          className="px-2 py-0.5 rounded-[5px] bg-[var(--surface)] border border-[var(--border)] hover:border-[var(--border-hover)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--ink-body)] text-left cursor-pointer transition-colors max-w-full truncate"
                        >
                          {node.name}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div
                  ref={scrollRef}
                  className="flex-1 min-h-0 overflow-y-auto fn-scroll px-3 py-2.5 flex flex-col gap-2"
                >

                  {messages.map((msg, idx) => {
                    const renderSetupHere =
                      isSetupCardVisible && idx === latestSetupMsgIdx;
                    const visibleActions = (msg.actions ?? []).filter(
                      (act) => !isSuppressedSparkleAction(act),
                    );

                    return (
                      <div
                        key={`${idx}-${msg.id}`}
                        className={
                          msg.role === 'user'
                            ? 'self-end max-w-[88%] rounded-[8px] bg-[var(--subtle-hover)] text-[var(--ink)] px-3 py-2 space-y-1.5 text-[13px] leading-[1.55]'
                            : 'self-start w-full bg-[var(--surface)] text-[var(--ink)] border border-[var(--border)] rounded-[8px] px-3 py-2.5 space-y-2 text-[13px] leading-[1.58]'
                        }
                      >
                        {msg.pageUpdate && (
                          <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[4px] bg-[var(--success-tint)] border border-[var(--success-border)] text-[var(--success-text)] text-[11.5px] font-semibold">
                            <CheckCircle2
                              className="w-3 h-3 shrink-0"
                              aria-hidden="true"
                            />
                            <span>
                              {isEn
                                ? `Updated · ${sanitizeAgentUiText(msg.pageUpdate.summary, true)}`
                                : `已更新 · ${sanitizeAgentUiText(msg.pageUpdate.summary, false)}`}
                            </span>
                          </div>
                        )}

                        <p className="whitespace-pre-wrap break-words">
                          {msg.text}
                        </p>

                        {renderSetupHere && (
                          <SidekickModelSetupCard
                            modelStatus={modelStatus}
                            requiredSlot={setupRequiredSlot}
                            onStatusUpdated={onModelStatusUpdated}
                            onOpenPluginConnect={onOpenPluginConnect}
                            onClose={onCloseModelSetup}
                          />
                        )}

                        {msg.artifact && (
                          <div className="space-y-2">
                            <SidekickDeliverableCard
                              projectId={projectId}
                              artifact={msg.artifact}
                              markdown={
                                msg.artifactMarkdown ??
                                buildArtifactFallbackMarkdown(msg.artifact)
                              }
                              artifactHistory={artifactHistory}
                              graph={graph}
                              onTraceGraphItem={onTraceGraphItem}
                              onOpenReportWorkbench={onOpenReportWorkbench}
                              onTriggerGapAction={onTriggerGapAction}
                              onRewriteSection={handleFallbackSectionRewrite}
                              onExportProjectJson={onExportProjectJson}
                            />
                          </div>
                        )}

                        {visibleActions.length > 0 && (
                          <div className="pt-1 space-y-0.5">
                            <span className="block text-[11.5px] font-semibold text-[var(--ink-secondary)] pb-1 border-b border-[var(--border-subtle)]">
                              {isEn ? 'Next Steps' : '下一步建议'}
                            </span>
                            {visibleActions.map((act) => (
                              <button
                                key={act.id}
                                type="button"
                                onClick={() => onTriggerAction(act)}
                                className="w-full text-left py-1.5 px-1 border-b border-[var(--border-subtle)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink-body)] hover:text-[var(--ink)] flex items-center gap-1.5 cursor-pointer transition-colors"
                              >
                                <span
                                  aria-hidden="true"
                                  className="text-[var(--ink-secondary)] shrink-0"
                                >
                                  →
                                </span>
                                <span className="truncate">
                                  {sanitizeAgentUiText(
                                    act.label.replace(/\s*→\s*$/, ''),
                                    isEn,
                                  )}
                                </span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {/* Single-instance Setup Card when explicitly enabled via prop */}
                  {isSetupCardVisible && latestSetupMsgIdx === -1 && (
                    <SidekickModelSetupCard
                      modelStatus={modelStatus}
                      requiredSlot={setupRequiredSlot}
                      onStatusUpdated={onModelStatusUpdated}
                      onOpenPluginConnect={onOpenPluginConnect}
                      onClose={onCloseModelSetup}
                    />
                  )}

                  {!workingState && !hasMessageNextSteps && nextStepSuggestions.length > 0 && (
                    <div
                      data-testid="sidekick-next-steps"
                      className="pt-1.5 space-y-0.5"
                    >
                      <div className="text-[11.5px] font-semibold text-[var(--ink-secondary)] pb-1 border-b border-[var(--border-subtle)]">
                        {isEn ? 'Next Steps' : '下一步建议'}
                      </div>
                      {nextStepSuggestions.map((step) => (
                        <button
                          key={step.label}
                          type="button"
                          onClick={() => onSendMessage(step.prompt)}
                          className="w-full text-left py-1.5 px-1 border-b border-[var(--border-subtle)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink-body)] hover:text-[var(--ink)] flex items-center gap-1.5 cursor-pointer transition-colors"
                        >
                          <span aria-hidden="true" className="text-[var(--ink-secondary)] shrink-0">
                            →
                          </span>
                          <span>{sanitizeAgentUiText(step.label, isEn)}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  {workingState && (
                    <>
                      {!workingState.promptPersisted && (
                        <div className="self-end max-w-[88%] rounded-[8px] bg-[var(--subtle-hover)] text-[var(--ink)] px-3 py-2 text-[13px] leading-[1.55]">
                          <p className="whitespace-pre-wrap break-words">
                            {workingState.prompt}
                          </p>
                        </div>
                      )}

                      <SidekickThinkingWaveCard
                        workingState={workingState}
                        engineCompactLabel={engineSummary.compactLabel}
                        isEn={isEn}
                      />

                      {(workingState.streamingText || workingState.pageUpdate) && (
                        <div className="self-start w-full bg-[var(--surface)] text-[var(--ink)] border border-[var(--border)] rounded-[8px] px-3 py-2.5 space-y-2 text-[13px] leading-[1.58]">
                          {workingState.pageUpdate && (
                            <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[4px] bg-[var(--success-tint)] border border-[var(--success-border)] text-[var(--success-text)] text-[11.5px] font-semibold">
                              <CheckCircle2
                                className="w-3 h-3 shrink-0"
                                aria-hidden="true"
                              />
                              <span>
                                {isEn
                                  ? `Updated · ${sanitizeAgentUiText(workingState.pageUpdate.summary, true)}`
                                  : `已更新 · ${sanitizeAgentUiText(workingState.pageUpdate.summary, false)}`}
                              </span>
                            </div>
                          )}

                          {workingState.streamingText && (
                            <p
                              data-testid="sidekick-streaming-text"
                              className="text-[13px] leading-[1.58] text-[var(--ink)] whitespace-pre-wrap break-words"
                            >
                              {workingState.streamingText}
                            </p>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>
            </div>

            {/* Clean Bottom Composer: <= 3 concise Quick Chips + Input (zero CLI strip, zero engine footer) */}
            <div className="border-t border-[var(--border)] bg-[var(--rail-bg)] px-3 py-2.5 space-y-2 shrink-0">
              <div
                data-testid="sidekick-quick-actions"
                className="flex flex-wrap items-center gap-1.5"
              >
                {quickPrompts.map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    disabled={Boolean(workingState)}
                    onClick={() => onSendMessage(item.prompt)}
                    className="h-[26px] px-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] hover:text-[var(--ink)] disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[11px] font-medium text-[var(--ink-secondary)] whitespace-nowrap cursor-pointer transition-colors shrink-0"
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              <form onSubmit={handleSubmit}>
                <label htmlFor="sidekick-floating-input" className="sr-only">
                  {isEn
                    ? 'Ask Sidekick about the current view'
                    : '向 Sidekick 提问当前页面内容'}
                </label>
                <div className="flex items-end gap-2 rounded-[8px] border border-[var(--border)] bg-[var(--surface)] focus-within:border-[var(--accent)] px-2.5 py-1.5 transition-colors">
                  <textarea
                    ref={textareaRef}
                    id="sidekick-floating-input"
                    rows={2}
                    value={draft}
                    disabled={Boolean(workingState)}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={handleKeyDown}
                    placeholder={
                      (isEn ? STAGE_PLACEHOLDER_EN : STAGE_PLACEHOLDER)[stage]
                    }
                    className="flex-1 min-w-0 max-h-[96px] bg-transparent border-0 resize-none text-[13px] leading-[1.5] text-[var(--ink)] placeholder:text-[var(--ink-secondary)] focus:outline-none py-0.5 disabled:text-[var(--disabled-ink)] disabled:opacity-100"
                  />
                  <button
                    type="submit"
                    disabled={!draft.trim() || Boolean(workingState)}
                    aria-label={
                      isEn ? 'Send message to Sidekick' : '发送消息给 Sidekick'
                    }
                    title={isEn ? 'Send (Enter)' : '发送 (Enter)'}
                    className="h-8 w-8 rounded-[6px] border border-[var(--accent-border)] bg-[var(--accent-tint)] hover:bg-[var(--accent-border)] text-[var(--accent-text)] disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed inline-flex items-center justify-center shrink-0 cursor-pointer transition-colors"
                  >
                    {workingState ? (
                      <Loader2
                        className="w-3.5 h-3.5 animate-spin"
                        aria-hidden="true"
                      />
                    ) : (
                      <ArrowUp className="w-4 h-4" aria-hidden="true" />
                    )}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}


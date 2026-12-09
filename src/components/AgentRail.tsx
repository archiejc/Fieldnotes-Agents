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
  Plus,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Terminal,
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
  CliHarnessId,
  CliHarnessProviderKind,
  ModelOnboardingStatus,
  TaskModelSlot,
} from '../domain/apiTypes';
import type { DerivedKnowledgeGraph } from '../domain/workspace';
import {
  downloadArtifactMarkdown,
  getArtifactMarkdownUrl,
  upsertModelProvider,
} from '../api/client';
import {
  SIDEKICK_CLI_ORDER,
  getCliHarnessCompactLabel,
  getCliHarnessDisplayName,
  isSupportedSidekickCliId,
  useLocale,
} from '../domain/i18n';
import { SidekickModelSetupCard } from './SidekickModelSetupCard';

const HARNESS_TO_PROVIDER_KIND: Record<CliHarnessId, CliHarnessProviderKind> = {
  codex: 'codex_cli',
  agy: 'antigravity_acp',
  pi: 'pi_cli',
  claude: 'claude_cli',
  dsh: 'dsh_cli',
};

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
  onOpenReportWorkbench?: () => void;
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
    {
      label: '导入 R-04 照片',
      prompt: '将 R-04 继电箱巡检照片加入本次调查',
    },
    { label: '恢复全部切片', prompt: '恢复全部切片' },
    { label: '模型设置', prompt: '配置模型' },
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
      label: '新增社区信任维度',
      prompt: '补充关注社区信任维度的新分析视角',
    },
    {
      label: '对比透镜',
      prompt: '对比安全与感知与运维故障链两套研究透镜',
    },
    { label: '模型设置', prompt: '配置模型' },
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
      label: '生成时间线',
      prompt: '基于当前知识图谱生成事件时间线',
    },
    {
      label: '导入 R-04 照片',
      prompt: '将 R-04 继电箱巡检照片纳入图谱',
    },
    {
      label: '检查证据缺口',
      prompt: '当前图谱还缺少哪些关键证据？',
    },
    { label: '模型设置', prompt: '配置模型' },
  ],
  synthesis: [
    {
      label: '精修核心结论',
      prompt: '结合知识图谱张力与原文切片，精修综合报告的核心结论章节',
    },
    {
      label: '审计引用溯源',
      prompt: '审计当前综合报告每段论点是否具备充分的 [SLC-*] 证据切片支撑',
    },
    {
      label: '生成时间线版本',
      prompt: '基于当前知识图谱生成按时间顺序排列的事件时间线报告',
    },
    {
      label: '检查证据缺口',
      prompt: '当前综合报告还存在哪些未闭环的证据缺口？',
    },
    { label: '模型设置', prompt: '配置模型' },
  ],
};

const CUSTOM_PROJECT_STAGE_PROMPTS: Record<
  StageId,
  ReadonlyArray<{ label: string; prompt: string }>
> = {
  sources: [
    {
      label: '讨论研究方案',
      prompt: '结合当前素材切片，帮我讨论接下来的研究方案与分析思路',
    },
    {
      label: '对比文献观点',
      prompt: '对比当前各份资料的核心方法、实验指标与潜在张力',
    },
    {
      label: '仅看表格与指标',
      prompt: '仅筛选包含表格与量化指标的切片',
    },
    { label: '恢复全部切片', prompt: '恢复全部切片' },
    { label: '模型设置', prompt: '配置模型' },
  ],
  ontology: [
    {
      label: '讨论本体方案',
      prompt: '结合当前聚焦切片，讨论适合本课题的本体实体与关系设计方案',
    },
    {
      label: '归纳 3 套透镜',
      prompt: '从聚焦切片归纳研究透镜',
    },
    {
      label: '对比透镜',
      prompt: '对比当前已有研究透镜的分析侧重与取舍',
    },
    { label: '模型设置', prompt: '配置模型' },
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
      label: '起草研究框架',
      prompt: '基于当前知识图谱起草一份研究框架',
    },
    {
      label: '检查证据缺口',
      prompt: '当前图谱还缺少哪些关键证据？',
    },
    { label: '模型设置', prompt: '配置模型' },
  ],
  synthesis: [
    {
      label: '精修核心结论',
      prompt: '结合知识图谱张力与原文切片，精修综合报告的核心结论章节',
    },
    {
      label: '审计引用溯源',
      prompt: '审计当前综合报告每段论点是否具备充分的 [SLC-*] 证据切片支撑',
    },
    {
      label: '生成时间线版本',
      prompt: '基于当前知识图谱生成按时间顺序排列的事件时间线报告',
    },
    {
      label: '检查证据缺口',
      prompt: '当前综合报告还存在哪些未闭环的证据缺口？',
    },
    { label: '模型设置', prompt: '配置模型' },
  ],
};

const STAGE_PLACEHOLDER: Record<StageId, string> = {
  sources: '讨论研究方案、对比原始素材，或筛选并聚焦证据切片…',
  ontology: '讨论本体设计、归纳或切换研究透镜，或扩展实体类型…',
  studio: '讨论研究发现、治理实体关系、高亮张力，或起草研究简报…',
  synthesis: '定向精修报告章节、核查 [SLC-*] 引用溯源，或改写研究框架…',
};

const STAGE_COMPACT_HINT: Record<StageId, string> = {
  sources: '向 Sidekick 提问…',
  ontology: '向 Sidekick 提问…',
  studio: '向 Sidekick 提问…',
  synthesis: '向 Sidekick 提问…',
};

const STAGE_PROMPTS_EN: Record<
  StageId,
  ReadonlyArray<{ label: string; prompt: string }>
> = {
  sources: [
    {
      label: 'Focus #WO-612 Contradiction',
      prompt: 'Focus slices on the Work Order #WO-612 repair vs. blackout contradiction',
    },
    { label: 'Video Only', prompt: 'Keep video modality slices only' },
    {
      label: 'Add R-04 Photo',
      prompt: 'Ingest the R-04 Relay Cabinet inspection photo into this study',
    },
    { label: 'Reset All Slices', prompt: 'Reset all slice filters' },
    { label: 'Model Setup', prompt: 'Configure models' },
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
      label: 'Add Community Trust',
      prompt: 'Add a community trust entity dimension to the ontology',
    },
    {
      label: 'Compare Lenses',
      prompt: 'Compare the Safety & Perception and Ops & Fault Chain lenses',
    },
    { label: 'Model Setup', prompt: 'Configure models' },
  ],
  studio: [
    {
      label: 'Highlight Tensions',
      prompt: 'Highlight core tensions and hypotheses in the knowledge graph',
    },
    {
      label: 'Draft Research Brief',
      prompt: 'Draft a research framework brief from the knowledge graph',
    },
    {
      label: 'Generate Timeline',
      prompt: 'Generate a chronological timeline from the knowledge graph',
    },
    {
      label: 'Add R-04 Photo',
      prompt: 'Ingest the R-04 Relay Cabinet inspection photo into the graph',
    },
    {
      label: 'Check Evidence Gaps',
      prompt: 'What key evidence gaps remain in the current graph?',
    },
    { label: 'Model Setup', prompt: 'Configure models' },
  ],
  synthesis: [
    {
      label: 'Refine Core Findings',
      prompt: 'Refine the core findings section with explicit graph tension and slice citations',
    },
    {
      label: 'Audit Citations',
      prompt: 'Audit every claim in the synthesis report for [SLC-*] evidence slice provenance',
    },
    {
      label: 'Generate Timeline',
      prompt: 'Generate a chronological synthesis timeline version from the graph',
    },
    {
      label: 'Check Evidence Gaps',
      prompt: 'What unclosed evidence gaps remain in the synthesis report?',
    },
    { label: 'Model Setup', prompt: 'Configure models' },
  ],
};

const CUSTOM_PROJECT_STAGE_PROMPTS_EN: Record<
  StageId,
  ReadonlyArray<{ label: string; prompt: string }>
> = {
  sources: [
    {
      label: 'Discuss Study Plan',
      prompt: 'Discuss next analytical steps based on the current evidence slices',
    },
    {
      label: 'Compare Sources',
      prompt: 'Compare methods, metrics, and tensions across uploaded sources',
    },
    {
      label: 'Tables & Metrics Only',
      prompt: 'Filter slices containing tables and quantitative metrics',
    },
    { label: 'Reset All Slices', prompt: 'Reset all slice filters' },
    { label: 'Model Setup', prompt: 'Configure models' },
  ],
  ontology: [
    {
      label: 'Discuss Ontology Schema',
      prompt: 'Discuss entity and relation schema design for the focused slices',
    },
    {
      label: 'Induce 3 Lenses',
      prompt: 'Induce candidate analytical lenses from focused slices',
    },
    {
      label: 'Compare Lenses',
      prompt: 'Compare trade-offs across the available analytical lenses',
    },
    { label: 'Model Setup', prompt: 'Configure models' },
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
      label: 'Draft Research Brief',
      prompt: 'Draft a research framework brief from the knowledge graph',
    },
    {
      label: 'Check Evidence Gaps',
      prompt: 'What key evidence gaps remain in the current graph?',
    },
    { label: 'Model Setup', prompt: 'Configure models' },
  ],
  synthesis: [
    {
      label: 'Refine Core Findings',
      prompt: 'Refine the core findings section with explicit graph tension and slice citations',
    },
    {
      label: 'Audit Citations',
      prompt: 'Audit every claim in the synthesis report for [SLC-*] evidence slice provenance',
    },
    {
      label: 'Generate Timeline',
      prompt: 'Generate a chronological synthesis timeline version from the graph',
    },
    {
      label: 'Check Evidence Gaps',
      prompt: 'What unclosed evidence gaps remain in the synthesis report?',
    },
    { label: 'Model Setup', prompt: 'Configure models' },
  ],
};

const STAGE_PLACEHOLDER_EN: Record<StageId, string> = {
  sources: 'Discuss study plans, compare raw sources, or filter evidence slices…',
  ontology: 'Discuss ontology schemas, induce or switch lenses, or add entity types…',
  studio: 'Explore findings, govern relations, highlight tensions, or draft a brief…',
  synthesis: 'Refine report sections, audit [SLC-*] citations, or rewrite the synthesis…',
};

const STAGE_COMPACT_HINT_EN: Record<StageId, string> = {
  sources: 'Ask Sidekick…',
  ontology: 'Ask Sidekick…',
  studio: 'Ask Sidekick…',
  synthesis: 'Ask Sidekick…',
};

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

export function lerpMatrixWaveHex(u: number): string {
  const uc = Math.max(0, Math.min(1, Number.isFinite(u) ? u : 0));
  const t = Math.min(1, Math.pow(uc, 1.15));
  const r = Math.round(0x52 + (0x18 - 0x52) * t);
  const g = Math.round(0x82 + (0x71 - 0x82) * t);
  const b = Math.round(0xd1 + (0xff - 0xd1) * t);
  const toHex = (n: number) => n.toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function computeMatrixWaveCell(u: number): {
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
  const color = lerpMatrixWaveHex(uc);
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
  }: {
    colRefs: React.MutableRefObject<Array<SVGRectElement | null>>;
    cellRefs: React.MutableRefObject<Array<SVGRectElement | null>>;
  }) {
    const columns: React.ReactNode[] = [];
    const cutouts: React.ReactNode[] = [];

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
          fill={lerpMatrixWaveHex(uCol)}
        />,
      );

      for (let r = 0; r < MATRIX_WAVE_ROWS; r += 1) {
        const uCell = computeCellWaveActivation(c, r, MATRIX_WAVE_INITIAL_CX);
        const cell = computeMatrixWaveCell(uCell);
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
            fill={MATRIX_CUTOUT_HEX}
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
          fill={MATRIX_CALM_HEX}
        />
        {columns}
        {cutouts}
      </svg>
    );
  },
  () => true,
);

/**
 * Slender 18px Micro-Grid Wave Strip (98x9 lattice with rounded #EEF7FF cutouts).
 * Rendered ONLY when `workingState !== null`; strictly 0 matrix DOM nodes during idle or empty states.
 */
function SidekickMatrixRipple({ paused }: { paused: boolean }) {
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
          colEl.setAttribute('fill', lerpMatrixWaveHex(uCol));
        }
        for (let r = 0; r < MATRIX_WAVE_ROWS; r += 1) {
          const cellEl = cellRefs.current[c * MATRIX_WAVE_ROWS + r];
          if (!cellEl) continue;
          const uCell = computeCellWaveActivation(c, r, cx);
          const cell = computeMatrixWaveCell(uCell);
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
  }, [paused, prefersReducedMotion]);

  return (
    <div
      data-testid="sidekick-matrix-ripple"
      style={{
        height: '18px',
        background: MATRIX_CUTOUT_HEX,
        borderBottom: 'none',
        overflow: 'hidden',
      }}
      className="w-full h-[18px] bg-[#EEF7FF] overflow-hidden shrink-0"
    >
      <MatrixWaveSvg colRefs={colRefs} cellRefs={cellRefs} />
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
      className="self-start shrink-0 box-border rounded-[8px] border border-[rgba(29,37,48,0.10)] bg-[#FDFDFD] shadow-none overflow-hidden flex flex-col"
    >
      {workingState.activeSkill && (
        <span className="sr-only">{workingState.activeSkill}</span>
      )}
      <SidekickMatrixRipple paused={paused} />
      <div
        style={{ height: '26px', padding: '0 7px 0 9px', background: '#FDFDFD' }}
        className="w-full h-[26px] bg-[#FDFDFD] flex items-center justify-between gap-1.5 shrink-0"
      >
        <div className="flex items-center gap-1 min-w-0 flex-1">
          <span className="text-[11.5px] font-semibold text-[#1D2530] truncate">
            {statusTitle}
          </span>
          <span className="text-[10.5px] text-[#525A66] shrink-0 max-w-[82px] truncate">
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
          className="w-[16px] h-[16px] rounded-full bg-[#F4F3EF] hover:bg-[#EFECE5] border border-[rgba(29,37,48,0.11)] text-[#4E5663] inline-flex items-center justify-center shrink-0 cursor-pointer p-0 transition-colors"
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
  onTriggerGapAction,
  onRewriteSection,
  onExportProjectJson,
}: {
  projectId?: string;
  artifact: GeneratedArtifact;
  markdown: string;
  artifactHistory?: GeneratedArtifact[];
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

  useEffect(() => {
    setSelectedVerIdx(initialVerIdx);
  }, [initialVerIdx]);

  const activeArtifact = matchingVersions[selectedVerIdx] ?? artifact;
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
      className="mt-2 rounded-[14px] border border-[rgba(29,37,48,0.11)] bg-[#FFFFFF] p-3.5 space-y-2.5 text-[#1D2530]"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[13px] font-semibold leading-snug text-[#1D2530]">
              {activeArtifact.title}
            </h3>

            {matchingVersions.length > 1 ? (
              <div
                role="group"
                aria-label={isEn ? 'Deliverable versions' : '研究产物版本'}
                data-testid="deliverable-version-switcher"
                className="inline-flex items-center gap-0.5 p-0.5 rounded-full lg-track"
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
                      className={`px-2 py-0.5 rounded-full font-mono text-[10.5px] cursor-pointer transition-all ${
                        active
                          ? 'bg-[#1D2530] font-semibold text-[#FFFFFF]'
                          : 'text-[#4E5663] hover:text-[#1D2530]'
                      }`}
                    >
                      v{vNum}
                    </button>
                  );
                })}
              </div>
            ) : (
              <span className="px-2 py-0.5 rounded-full bg-[#F6F5F1] font-mono text-[10.5px] font-medium text-[#525A66]">
                v{versionNo}
              </span>
            )}
          </div>

          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#EAF4EE] text-[#1F6A4A] text-[11px] font-medium">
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
            className="lg-btn min-h-[26px] px-2.5 rounded-full text-[11px] font-medium text-[#1D2530] inline-flex items-center gap-1 cursor-pointer"
          >
            {copied ? (
              <Check className="w-3 h-3 text-[#1F6A4A]" aria-hidden="true" />
            ) : (
              <Copy
                className="w-3 h-3 text-[#525A66]"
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
              className="lg-btn min-h-[26px] px-2 rounded-full text-[11px] font-medium text-[#4E5663] hover:text-[#1D2530] inline-flex items-center gap-1 cursor-pointer"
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
              className="lg-btn min-h-[26px] px-2 rounded-full text-[11px] font-medium text-[#4E5663] hover:text-[#1D2530] inline-flex items-center gap-1 cursor-pointer"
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
              className="lg-btn min-h-[26px] px-2 rounded-full text-[11px] font-medium text-[#4E5663] hover:text-[#1D2530] inline-flex items-center gap-1 cursor-pointer"
            >
              <FileJson className="w-3 h-3" aria-hidden="true" />
              <span>JSON</span>
            </button>
          )}
        </div>
      </div>

      <div className="divide-y divide-[rgba(29,37,48,0.08)] rounded-[12px] border border-[rgba(29,37,48,0.10)] bg-[#F8F7F4] overflow-hidden">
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
                    <p className="text-[12px] font-semibold text-[#1D2530] group-hover:text-[#2C5877]">
                      {sec.heading}
                    </p>
                    <p className="text-[11.5px] text-[#525A66] leading-snug">
                      {sec.takeaway}
                    </p>
                  </div>
                  {isExp ? (
                    <ChevronUp
                      className="w-3.5 h-3.5 text-[#525A66] shrink-0 mt-0.5"
                      aria-hidden="true"
                    />
                  ) : (
                    <ChevronDown
                      className="w-3.5 h-3.5 text-[#525A66] shrink-0 mt-0.5"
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
                    className="lg-btn min-h-[22px] px-2 rounded-full text-[10.5px] font-medium text-[#4E5663] hover:text-[#1D2530] inline-flex items-center gap-1 shrink-0 cursor-pointer"
                  >
                    <Edit3 className="w-2.5 h-2.5" aria-hidden="true" />
                    <span>{isEn ? 'Rewrite' : '改写'}</span>
                  </button>
                )}
              </div>

              <div className="fn-accordion" data-open={isExp ? 'true' : 'false'}>
                <div className="fn-accordion-inner">
                  <p className="pt-1.5 border-t border-[rgba(29,37,48,0.08)] text-[12px] leading-relaxed text-[#4E5663]">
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
                    className="flex-1 min-w-0 h-7 rounded-lg border border-[rgba(29,37,48,0.11)] bg-[#FFFFFF] px-2.5 text-[11.5px] text-[#1D2530]"
                  />
                  <button
                    type="submit"
                    disabled={!rewriteDraft.trim()}
                    className="min-h-[28px] px-2.5 rounded-full bg-[#1D2530] hover:bg-[#2A3442] disabled:opacity-40 text-[#FFFFFF] text-[11px] font-semibold cursor-pointer transition-colors"
                  >
                    {isEn ? 'Apply' : '应用'}
                  </button>
                </form>
              )}

              {(sec.citedEdgeIds.length > 0 || sec.citedNodeIds.length > 0) && (
                <div className="pt-1 flex flex-wrap gap-1">
                  {sec.citedEdgeIds.map((eid) => {
                    const edge = graph.edges.find((e) => e.id === eid);
                    if (!edge) return null;
                    return (
                      <button
                        key={eid}
                        type="button"
                        onClick={() => onTraceGraphItem(eid)}
                        className="px-2 py-0.5 rounded-full bg-[#FFFFFF] border border-[rgba(29,37,48,0.11)] hover:border-[#2C5877] text-[11px] font-medium text-[#2C5877] cursor-pointer"
                      >
                        {edge.relationLabel}
                      </button>
                    );
                  })}
                  {sec.citedNodeIds.map((nid) => {
                    const node = graph.nodes.find((n) => n.id === nid);
                    if (!node) return null;
                    return (
                      <button
                        key={nid}
                        type="button"
                        onClick={() => onTraceGraphItem(nid)}
                        className="px-2 py-0.5 rounded-full bg-[#FFFFFF] border border-[rgba(29,37,48,0.11)] hover:border-[rgba(29,37,48,0.22)] text-[11px] font-medium text-[#1D2530] cursor-pointer"
                      >
                        {node.name}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {activeArtifact.evidenceGaps.length > 0 && (
        <div className="pt-0.5 flex flex-wrap items-center gap-1.5">
          <span className="lg-eyebrow">{isEn ? 'Next Steps' : '下一步'}</span>
          {activeArtifact.evidenceGaps.slice(0, 3).map((gap) => (
            <button
              key={gap.id}
              type="button"
              title={gap.detail}
              onClick={() => onTriggerGapAction(gap)}
              className="lg-btn min-h-[24px] px-2.5 rounded-full text-[11px] font-medium text-[#1D2530] inline-flex items-center gap-1 cursor-pointer"
            >
              <Plus
                className="w-2.5 h-2.5 text-[#2C5877]"
                aria-hidden="true"
              />
              <span>{gap.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Collapsible Fixed Right Sidekick Dock:
 * Occupies a clean right-hand Flex rail beside the main workspace (`flex-1 min-w-0`),
 * never floating over or occluding lists, tables, synthesis prose, or graph canvas.
 * Includes bottom Host CLI Harness hot-switching and stage-aware contextual quick actions.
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
  onOpenModelSetup,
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
  const [switchingHarness, setSwitchingHarness] = useState<CliHarnessId | null>(null);
  const [switchNotice, setSwitchNotice] = useState<string | null>(null);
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

  const handleHotSwitchCliHarness = async (harnessId: CliHarnessId) => {
    if (switchingHarness || workingState) return;
    const displayName = getCliHarnessDisplayName(harnessId, locale);
    const targetHarness = cliHarnesses.find((h) => h.id === harnessId);

    // For Local Deploy, if endpoint isn't healthy yet, open setup card directly so user can configure & test
    if (harnessId === 'pi' && !targetHarness?.ready && !modelStatus?.localDeploy?.healthy) {
      onOpenModelSetup?.();
      return;
    }

    setSwitchingHarness(harnessId);
    setSwitchNotice(null);
    try {
      const providerKind = HARNESS_TO_PROVIDER_KIND[harnessId];
      const existingProvider = modelStatus?.providers?.find(
        (p) => p.kind === providerKind,
      );
      const localDefaultModel =
        harnessId === 'pi'
          ? (modelStatus?.localDeploy?.defaultModel ||
            modelStatus?.localDeploy?.availableModels?.[0] ||
            existingProvider?.defaultModel ||
            'default')
          : 'default';
      const next = await upsertModelProvider({
        ...(existingProvider?.id ? { id: existingProvider.id } : {}),
        kind: providerKind,
        label: displayName,
        ...(harnessId === 'pi'
          ? {
              baseUrl:
                existingProvider?.baseUrl ??
                modelStatus?.localDeploy?.baseUrl ??
                'http://127.0.0.1:8000/v1',
              defaultModel: localDefaultModel,
              timeoutSec: modelStatus?.localDeploy?.timeoutSec ?? 60,
            }
          : {}),
        enabled: true,
        bindSlots: {
          fast_extract: localDefaultModel,
          deep_reasoning: localDefaultModel,
        },
      });
      onModelStatusUpdated?.(next);
      setSwitchNotice(
        isEn ? `Switched to ${displayName}` : `已切换至 ${displayName}`,
      );
    } catch {
      onOpenModelSetup?.();
    } finally {
      setSwitchingHarness(null);
    }
  };

  const userTurnCount = messages.filter((m) => m.role === 'user').length;
  const quickPrompts = isEn
    ? isCase04Seed === false
      ? CUSTOM_PROJECT_STAGE_PROMPTS_EN[stage]
      : STAGE_PROMPTS_EN[stage]
    : isCase04Seed === false
      ? CUSTOM_PROJECT_STAGE_PROMPTS[stage]
      : STAGE_PROMPTS[stage];
  const engineSummary = useMemo(
    () => formatActiveEngineSummary(modelStatus, locale),
    [modelStatus, locale],
  );

  const cliHarnesses = useMemo(() => {
    const incomingById = new Map<string, NonNullable<ModelOnboardingStatus['cliHarnesses']>[number]>();
    for (const item of modelStatus?.cliHarnesses ?? []) {
      if (isSupportedSidekickCliId(item.id)) {
        incomingById.set(item.id, item);
      }
    }
    return SIDEKICK_CLI_ORDER.map((id) => {
      const existing = incomingById.get(id);
      const displayName = getCliHarnessDisplayName(id, locale);
      if (existing) {
        return {
          ...existing,
          displayName,
        };
      }
      return {
        id,
        providerKind: HARNESS_TO_PROVIDER_KIND[id],
        displayName,
        binaryName: id === 'pi' ? 'local' : id,
        binaryPath: null,
        installed: false,
        loggedIn: false,
        ready: false,
        authMode: 'none',
        statusText: '',
        loginHint: '',
        eligibleSlots: ['fast_extract', 'deep_reasoning'] as const,
      };
    });
  }, [modelStatus?.cliHarnesses, locale]);

  const activeCliHarnessId =
    modelStatus?.activeCliHarnessId &&
    isSupportedSidekickCliId(modelStatus.activeCliHarnessId)
      ? modelStatus.activeCliHarnessId
      : null;

  return (
    <aside
      aria-label={isEn ? 'Sidekick command and thread bar' : 'Sidekick 指令与对话栏'}
      data-testid="sidekick-right-dock"
      className={
        isExpanded
          ? 'fixed inset-y-[56px] right-0 z-40 w-[min(360px,100vw)] lg:static lg:inset-auto lg:z-auto lg:w-[308px] xl:w-[368px] shrink-0 h-[calc(100dvh-56px)] lg:h-full flex flex-col'
          : 'hidden lg:flex lg:w-[44px] shrink-0 h-full flex-col'
      }
    >
      <div
        ref={dockRef}
        className="fn-dock-shell lg-dock w-full h-full flex flex-col bg-[#F8F7F4] border-l border-[rgba(29,37,48,0.11)] overflow-hidden"
      >
        {!isExpanded ? (
          /* Slim Collapsed Right Rail (zero bottom occlusion) */
          <div className="flex flex-col items-center py-3 px-1.5 gap-3 h-full">
            <button
              type="button"
              onClick={handleExpandDock}
              aria-label={isEn ? 'Expand Sidekick composer' : '展开 Sidekick 输入栏'}
              title={isEn ? 'Expand Sidekick Dock' : '展开右侧 Sidekick 栏'}
              className="lg-btn h-8 w-8 rounded-[8px] inline-flex items-center justify-center text-[#1D2530] cursor-pointer"
            >
              <PanelRightOpen className="w-4 h-4" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={handleExpandDock}
              aria-label={isEn ? 'Expand Sidekick thread' : '展开 Sidekick 对话记录'}
              className="flex flex-col items-center gap-1.5 py-2 px-1 rounded-[8px] hover:bg-[#EFECE5] text-[#525A66] hover:text-[#1D2530] transition-colors cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5 text-[#2C5877]" aria-hidden="true" />
              <span className="[writing-mode:vertical-rl] text-[11.5px] font-medium tracking-wider">
                Sidekick
              </span>
              {userTurnCount > 0 && (
                <span className="px-1.5 py-0.5 rounded-[4px] bg-[#EFECE5] text-[10.5px] font-mono font-medium text-[#1D2530] tabular-nums">
                  {messages.length}
                </span>
              )}
            </button>

            {modelStatus && (
              <span
                data-testid="sidekick-pill-model-tag"
                title={engineSummary.fullLabel}
                className="mt-auto [writing-mode:vertical-rl] px-1 py-1.5 rounded-[4px] bg-[#EFECE5] text-[10px] font-mono text-[#525A66] max-h-[110px] truncate"
              >
                {engineSummary.compactLabel}
              </span>
            )}
          </div>
        ) : (
          /* Expanded Fixed Right Sidekick Dock */
          <div className="fn-reveal flex flex-col h-full min-h-0">
            {/* Dock Header */}
            <div className="px-3.5 py-2.5 border-b border-[rgba(29,37,48,0.08)] bg-[#F8F7F4] flex items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                <Sparkles
                  className="w-3.5 h-3.5 text-[#2C5877] shrink-0"
                  aria-hidden="true"
                />
                <span className="text-[13px] font-semibold text-[#1D2530] shrink-0">
                  Sidekick
                </span>
                <span className="text-[12px] text-[#525A66] truncate">
                  · {contextLabel}
                </span>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {onOpenModelSetup && !isSetupCardVisible ? (
                  <button
                    type="button"
                    data-testid="sidekick-active-model-badge"
                    onClick={onOpenModelSetup}
                    title={engineSummary.fullLabel}
                    aria-label={
                      isEn
                        ? `Current AI engine: ${engineSummary.fullLabel} (Click to switch)`
                        : `当前 AI 引擎：${engineSummary.fullLabel}（点击切换）`
                    }
                    className={`h-[26px] px-2 rounded-[6px] border text-[11px] font-mono font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors max-w-[140px] ${
                      engineSummary.configured
                        ? 'bg-[#FFFFFF] border-[rgba(29,37,48,0.11)] text-[#1D2530] hover:bg-[#F4F3EF]'
                        : 'bg-[#FEF6E7] border-[#E8CEA3] text-[#B45309]'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                        engineSummary.configured ? 'bg-[#1F6A4A]' : 'bg-[#B45309]'
                      }`}
                    />
                    <span className="truncate">{engineSummary.shortLabel}</span>
                    <SlidersHorizontal
                      className="w-3 h-3 shrink-0 text-[#4E5663]"
                      aria-hidden="true"
                    />
                  </button>
                ) : modelStatus && !isSetupCardVisible ? (
                  <span
                    data-testid="sidekick-active-model-badge"
                    title={engineSummary.fullLabel}
                    className="h-[24px] px-2 rounded-[6px] border border-[rgba(29,37,48,0.11)] bg-[#FFFFFF] text-[11px] font-mono font-medium text-[#4E5663] inline-flex items-center gap-1.5 max-w-[140px]"
                  >
                    <span
                      aria-hidden="true"
                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                        engineSummary.configured ? 'bg-[#1F6A4A]' : 'bg-[#B45309]'
                      }`}
                    />
                    <span className="truncate">{engineSummary.shortLabel}</span>
                  </span>
                ) : null}

                <button
                  type="button"
                  onClick={handleMinimizeDock}
                  aria-label={isEn ? 'Minimize Sidekick' : '收起 Sidekick'}
                  title={isEn ? 'Collapse Sidekick Dock' : '收起右侧 Sidekick 栏'}
                  className="lg-btn h-[26px] w-[26px] rounded-[6px] text-[#525A66] hover:text-[#1D2530] inline-flex items-center justify-center cursor-pointer shrink-0"
                >
                  <PanelRightClose className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>

            {recentPageUpdate && (
              <div className="px-3.5 py-1.5 border-b border-[rgba(29,37,48,0.08)] bg-[#EAF4EE] text-[#1F6A4A] text-[12px] font-medium flex items-center gap-1.5 shrink-0">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{recentPageUpdate.summary}</span>
              </div>
            )}

            {/* Thread Accordion (retains .fn-dock-shell > .fn-reveal > .fn-accordion[data-open="true"] contract) */}
            <div
              className="fn-accordion flex-1 min-h-0 flex flex-col"
              data-open={threadOpen ? 'true' : 'false'}
            >
              <div className="fn-accordion-inner flex-1 min-h-0 flex flex-col">
                <div
                  ref={scrollRef}
                  className="flex-1 min-h-0 overflow-y-auto fn-scroll px-[12px] py-[10px] flex flex-col gap-[6px]"
                >
                  {messages.map((msg, idx) => {
                    const renderSetupHere =
                      isSetupCardVisible && idx === latestSetupMsgIdx;
                    const showReopenSetupBtn =
                      Boolean(msg.modelSetupCard) && !renderSetupHere;

                    return (
                      <div
                        key={`${idx}-${msg.id}`}
                        className={
                          msg.role === 'user'
                            ? 'self-end max-w-[88%] rounded-[13px_13px_4px_13px] bg-[#EFECE5] text-[#1D2530] px-3 py-2 space-y-2 text-[13px] leading-[1.55]'
                            : 'self-start w-full bg-[#FFFFFF] text-[#1D2530] border border-[rgba(29,37,48,0.09)] rounded-[13px_13px_13px_4px] px-3 py-2.5 space-y-2 text-[13px] leading-[1.58]'
                        }
                      >
                        {msg.pageUpdate && (
                          <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[4px] bg-[#EAF4EE] border border-[#BBDAD7] text-[#1F6A4A] text-[11.5px] font-semibold">
                            <CheckCircle2
                              className="w-3 h-3 shrink-0"
                              aria-hidden="true"
                            />
                            <span>
                              {isEn
                                ? `Updated · ${msg.pageUpdate.summary}`
                                : `已更新 · ${msg.pageUpdate.summary}`}
                            </span>
                          </div>
                        )}

                        <p className="whitespace-pre-wrap break-words">{msg.text}</p>

                        {renderSetupHere && (
                          <SidekickModelSetupCard
                            modelStatus={modelStatus}
                            requiredSlot={setupRequiredSlot}
                            onStatusUpdated={onModelStatusUpdated}
                            onOpenPluginConnect={onOpenPluginConnect}
                            onClose={onCloseModelSetup}
                          />
                        )}

                        {showReopenSetupBtn && (
                          <div>
                            <button
                              type="button"
                              onClick={() =>
                                onTriggerAction({
                                  id: `reopen-setup-${idx}-${msg.id}`,
                                  label: modelStatus?.configured
                                    ? isEn
                                      ? 'Switch AI Engine'
                                      : '切换 AI 引擎'
                                    : isEn
                                      ? 'Configure Models'
                                      : '配置模型',
                                  actionType: 'open_model_setup',
                                  payload: 'card',
                                })
                              }
                              className="lg-btn h-[28px] px-2.5 rounded-[6px] text-[12px] font-medium text-[#2C5877] inline-flex items-center gap-1.5 cursor-pointer"
                            >
                              <Sparkles
                                className="w-3 h-3 shrink-0"
                                aria-hidden="true"
                              />
                              <span>
                                {modelStatus?.configured
                                  ? isEn
                                    ? `Active: ${engineSummary.shortLabel} · Switch`
                                    : `当前引擎：${engineSummary.shortLabel} · 切换`
                                  : isEn
                                    ? 'Configure Models'
                                    : '配置模型'}
                              </span>
                            </button>
                          </div>
                        )}

                        {msg.artifact && (
                          <div className="space-y-2">
                            {onOpenReportWorkbench && (
                              <button
                                type="button"
                                onClick={onOpenReportWorkbench}
                                className="w-full lg-btn h-[30px] px-2.5 rounded-[8px] text-[12px] font-medium text-[#2C5877] inline-flex items-center justify-center gap-1.5 cursor-pointer"
                              >
                                <FileText className="w-3.5 h-3.5" aria-hidden="true" />
                                <span>
                                  {isEn
                                    ? 'Open in Widescreen Report Workbench'
                                    : '在宽屏综合报告工作台查看'}
                                </span>
                              </button>
                            )}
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
                              onTriggerGapAction={onTriggerGapAction}
                              onRewriteSection={handleFallbackSectionRewrite}
                              onExportProjectJson={onExportProjectJson}
                            />
                          </div>
                        )}

                        {msg.actions && msg.actions.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 pt-1">
                            {msg.actions.map((act) => (
                              <button
                                key={act.id}
                                type="button"
                                onClick={() => onTriggerAction(act)}
                                className="lg-btn h-[26px] px-2.5 rounded-[6px] text-[11.5px] font-medium text-[#2C5877] cursor-pointer inline-flex items-center gap-1"
                              >
                                <Sparkles
                                  className="w-3 h-3 shrink-0"
                                  aria-hidden="true"
                                />
                                <span>{act.label}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {/* Single-instance Setup Card when opened directly without a setup message */}
                  {isSetupCardVisible && latestSetupMsgIdx === -1 && (
                    <SidekickModelSetupCard
                      modelStatus={modelStatus}
                      requiredSlot={setupRequiredSlot}
                      onStatusUpdated={onModelStatusUpdated}
                      onOpenPluginConnect={onOpenPluginConnect}
                      onClose={onCloseModelSetup}
                    />
                  )}

                  {workingState && (
                    <>
                      {!workingState.promptPersisted && (
                        <div className="self-end max-w-[88%] rounded-[13px_13px_4px_13px] bg-[#EFECE5] text-[#1D2530] px-3 py-2 text-[13px] leading-[1.55]">
                          <p className="whitespace-pre-wrap break-words">{workingState.prompt}</p>
                        </div>
                      )}

                      <SidekickThinkingWaveCard
                        workingState={workingState}
                        engineCompactLabel={engineSummary.compactLabel}
                        isEn={isEn}
                      />

                      {(workingState.streamingText || workingState.pageUpdate) && (
                        <div className="self-start w-full bg-[#FFFFFF] text-[#1D2530] border border-[rgba(29,37,48,0.09)] rounded-[13px_13px_13px_4px] px-3 py-2.5 space-y-2 text-[13px] leading-[1.58]">
                          {workingState.pageUpdate && (
                            <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[4px] bg-[#EAF4EE] border border-[#BBDAD7] text-[#1F6A4A] text-[11.5px] font-semibold">
                              <CheckCircle2
                                className="w-3 h-3 shrink-0"
                                aria-hidden="true"
                              />
                              <span>
                                {isEn
                                  ? `Updated · ${workingState.pageUpdate.summary}`
                                  : `已更新 · ${workingState.pageUpdate.summary}`}
                              </span>
                            </div>
                          )}

                          {workingState.streamingText && (
                            <p
                              data-testid="sidekick-streaming-text"
                              className="text-[13px] leading-[1.58] text-[#1D2530] whitespace-pre-wrap break-words"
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

            {/* Bottom Composer: Stage Contextual Quick Actions + Host CLI Harness Hot-Switcher + Input */}
            <div className="border-t border-[rgba(29,37,48,0.08)] bg-[#F8F7F4] px-3 py-2.5 space-y-2 shrink-0">
              {/* Stage Contextual Quick Actions */}
              <div
                data-testid="sidekick-quick-actions"
                className="flex flex-wrap items-center gap-1.5"
              >
                {quickPrompts.map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    disabled={Boolean(workingState)}
                    onClick={() =>
                      (item.label === '模型设置' || item.label === 'Model Setup') &&
                      onOpenModelSetup
                        ? onOpenModelSetup()
                        : onSendMessage(item.prompt)
                    }
                    className="h-[26px] px-2 rounded-[6px] border border-[rgba(29,37,48,0.11)] bg-[#FFFFFF] hover:bg-[#F4F3EF] hover:text-[#1D2530] disabled:opacity-40 text-[11.5px] font-medium text-[#4E5663] whitespace-nowrap cursor-pointer transition-colors shrink-0"
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              {/* Input Form */}
              <form onSubmit={handleSubmit}>
                <label htmlFor="sidekick-floating-input" className="sr-only">
                  {isEn
                    ? 'Ask Sidekick about the current view'
                    : '向 Sidekick 提问当前页面内容'}
                </label>
                <div className="flex items-end gap-2 rounded-[10px] border border-[rgba(29,37,48,0.11)] bg-[#FFFFFF] focus-within:border-[#1D2530] px-2.5 py-1.5 transition-colors">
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
                    className="flex-1 min-w-0 max-h-[96px] bg-transparent border-0 resize-none text-[13px] leading-[1.5] text-[#1D2530] placeholder:text-[#525A66] focus:outline-none py-0.5 disabled:opacity-60"
                  />
                  <button
                    type="submit"
                    disabled={!draft.trim() || Boolean(workingState)}
                    aria-label={
                      isEn ? 'Send message to Sidekick' : '发送消息给 Sidekick'
                    }
                    title={isEn ? 'Send (Enter)' : '发送 (Enter)'}
                    className="h-8 w-8 rounded-[8px] bg-[#1D2530] hover:bg-[#2A3442] text-[#FFFFFF] disabled:opacity-30 inline-flex items-center justify-center shrink-0 cursor-pointer transition-colors"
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

              {/* Host CLI Harness Hot-Switcher Strip (Strictly 5 items: Codex, Antigravity, 本地部署, Claude Code, DeepSeek Harness) */}
              <div
                data-testid="sidekick-cli-harness-switcher"
                className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5 min-w-0"
              >
                <div className="flex flex-wrap items-center gap-1 min-w-0">
                  <Terminal
                    className="w-3 h-3 text-[#525A66] shrink-0"
                    aria-hidden="true"
                  />
                  <span className="text-[11px] font-medium text-[#525A66] shrink-0">
                    CLI:
                  </span>
                  {cliHarnesses.map((h) => {
                    const isActive = activeCliHarnessId === h.id;
                    const isSwitching = switchingHarness === h.id;
                    const buttonLabel = getCliHarnessCompactLabel(h.id, locale);
                    const isReady =
                      h.ready ||
                      (h.id === 'pi' && Boolean(modelStatus?.localDeploy?.healthy));
                    const localServiceHint =
                      h.id === 'pi' && modelStatus?.localDeploy?.serviceName
                        ? ` · ${modelStatus.localDeploy.serviceName}`
                        : '';
                    return (
                      <button
                        key={h.id}
                        type="button"
                        data-testid={`dock-cli-switch-${h.id}`}
                        disabled={Boolean(switchingHarness) || Boolean(workingState)}
                        title={
                          isReady
                            ? `${h.displayName}${localServiceHint} (${isEn ? 'Ready' : '就绪'})`
                            : `${h.displayName}${localServiceHint} (${isEn ? 'Click to switch / configure' : '点击切换或配置'})`
                        }
                        onClick={() => void handleHotSwitchCliHarness(h.id)}
                        className={`h-[22px] px-1.5 rounded-[5px] border text-[11px] inline-flex items-center gap-1 cursor-pointer transition-colors shrink-0 whitespace-nowrap ${
                          isActive
                            ? 'bg-[#1D2530] border-[#1D2530] text-[#FFFFFF] font-semibold'
                            : isReady
                              ? 'bg-[#FFFFFF] border-[rgba(29,37,48,0.11)] text-[#1D2530] hover:bg-[#F4F3EF]'
                              : 'bg-transparent border-[rgba(29,37,48,0.08)] text-[#525A66] hover:bg-[#F4F3EF] hover:text-[#1D2530]'
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                            isActive
                              ? 'bg-[#FFFFFF]'
                              : isReady
                                ? 'bg-[#1F6A4A]'
                                : 'bg-[#BFB8AA]'
                          }`}
                        />
                        <span>{isSwitching ? '…' : buttonLabel}</span>
                      </button>
                    );
                  })}
                </div>
                {switchNotice && (
                  <span className="text-[11px] text-[#1F6A4A] font-medium truncate shrink-0">
                    {switchNotice}
                  </span>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}


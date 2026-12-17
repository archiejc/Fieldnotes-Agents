import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  Copy,
  ExternalLink,
  FileText,
  FolderSync,
  Network,
  PanelRight,
  Sparkles,
  Wand2,
  X,
} from 'lucide-react';
import {
  ENTITY_COLOR_STYLES,
  type DataSlice,
  type GeneratedArtifact,
  type ProjectSource,
} from '../domain/data';
import {
  extractSliceCitationIds,
  getReportVersionKey,
  parseReportOutline,
  resolveReportSelection,
  stripLeadingSectionNumber,
} from '../domain/reportHelpers';
import {
  computeAntiOverlapLayout,
  computeGraphBounds,
  resolveCanonicalEdgeNature,
} from '../domain/graphLayout';
import type { DerivedKnowledgeGraph } from '../domain/workspace';
import {
  formatExcerptChipLabel,
  formatSourceSpanCount,
  useLocale,
} from '../domain/i18n';
import {
  AcademicProse,
  InlineAcademicText,
  extractInlineGraphRefIds,
  type GraphRefLookupItem,
} from './AcademicContent';
import { BreadcrumbDrillBar, type BreadcrumbNode } from './BreadcrumbDrillBar';
import { useTheme } from '../domain/theme';
import { ENTITY_SEMANTIC_COLORS_DARK } from '../lib/designTokens';

export interface SynthesisReportWorkbenchProps {
  projectId?: string;
  artifact: GeneratedArtifact | null;
  artifactHistory?: GeneratedArtifact[];
  selection?: ReturnType<typeof resolveReportSelection>;
  onSelectVersion?: (key: string | null) => void;
  graph: DerivedKnowledgeGraph;
  slices: DataSlice[];
  sources: ProjectSource[];
  compactSplit?: boolean;
  exportTitle?: string;
  exportMarkdown?: string;
  defaultGraphPreviewOpen?: boolean;
  onTraceGraphItem: (itemId: string) => void;
  onInspectSlice?: (sliceId: string) => void;
  onRequestSectionRefinement?: (
    artifact: GeneratedArtifact,
    sectionIndex: number,
    sectionHeading: string,
  ) => void;
  onGenerateReport?: () => void;
  onOpenGoogleDrive?: () => void;
}

function truncateCompactLabel(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

function buildFallbackMarkdown(artifact: GeneratedArtifact): string {
  if (artifact.markdownContent && artifact.markdownContent.trim().length > 0) {
    return artifact.markdownContent;
  }
  const lines: string[] = [
    `# ${artifact.title}`,
    '',
    artifact.subtitle ? `> ${artifact.subtitle}` : '',
    '',
  ].filter(Boolean);
  for (const sec of artifact.sections) {
    lines.push(`## ${sec.heading}`, '');
    if (sec.takeaway) lines.push(`> ${sec.takeaway}`, '');
    lines.push(sec.body, '');
  }
  return `${lines.join('\n').trim()}\n`;
}

export function SynthesisReportWorkbench({
  projectId,
  artifact,
  artifactHistory = [],
  selection,
  onSelectVersion,
  graph,
  slices,
  sources,
  compactSplit = false,
  exportTitle,
  exportMarkdown,
  defaultGraphPreviewOpen = false,
  onTraceGraphItem,
  onInspectSlice,
  onRequestSectionRefinement,
  onGenerateReport,
  onOpenGoogleDrive,
}: SynthesisReportWorkbenchProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === 'dark';
  const entityPalette = isDark ? ENTITY_SEMANTIC_COLORS_DARK : ENTITY_COLOR_STYLES;

  const [selectedVersionKey, setSelectedVersionKey] = useState<string | null>(
    null,
  );
  const { versions, activeArtifact, activeVersionKey, latestIndex, versionNo } = useMemo(
    () => selection ?? resolveReportSelection(artifact, artifactHistory, selectedVersionKey),
    [selection, artifact, artifactHistory, selectedVersionKey],
  );
  const [activeSectionId, setActiveSectionId] = useState<string | null>(null);
  const [graphPreviewOpen, setGraphPreviewOpen] = useState<boolean>(
    defaultGraphPreviewOpen,
  );
  const [previewSelectedNodeId, setPreviewSelectedNodeId] = useState<string | null>(
    null,
  );
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (defaultGraphPreviewOpen) {
      setGraphPreviewOpen(true);
    }
  }, [defaultGraphPreviewOpen]);

  const outline = useMemo(
    () => parseReportOutline(activeArtifact),
    [activeArtifact],
  );

  const nodeMap = useMemo(
    () => new Map(graph.nodes.map((n) => [n.id, n])),
    [graph.nodes],
  );
  const edgeMap = useMemo(
    () => new Map(graph.edges.map((e) => [e.id, e])),
    [graph.edges],
  );
  const sliceMap = useMemo(
    () => new Map(slices.map((s) => [s.id, s])),
    [slices],
  );

  const graphRefs = useMemo(() => {
    const map = new Map<string, GraphRefLookupItem>();
    for (const node of graph.nodes) {
      const item: GraphRefLookupItem = {
        id: node.id,
        kind: 'node',
        label: node.name,
        shortLabel: truncateCompactLabel(node.name, 30),
        tooltip: `${node.name} (${node.entityTypeName} · ${node.id})`,
      };
      map.set(node.id, item);
      map.set(node.id.toLowerCase(), item);
    }
    for (const edge of graph.edges) {
      const nature = resolveCanonicalEdgeNature(edge);
      const isTension = nature === 'tension' || nature === 'hypothesis';
      const fullTriple = `${edge.fromName} → ${edge.relationLabel} → ${edge.toName}`;
      const shortLabel =
        fullTriple.length <= 42
          ? fullTriple
          : `${truncateCompactLabel(edge.fromName, 14)} → ${edge.relationLabel} → ${truncateCompactLabel(edge.toName, 14)}`;
      const item: GraphRefLookupItem = {
        id: edge.id,
        kind: 'edge',
        label: fullTriple,
        shortLabel,
        isTension,
        tooltip: `${fullTriple} (${edge.id})`,
      };
      map.set(edge.id, item);
      map.set(edge.id.toLowerCase(), item);
    }
    return map;
  }, [graph.nodes, graph.edges]);

  const previewGraphLayout = useMemo(() => {
    if (!graphPreviewOpen || graph.nodes.length === 0) return null;
    const previewNodes = graph.nodes.slice(0, 32);
    const allowedIds = new Set(previewNodes.map((n) => n.id));
    const previewEdges = graph.edges.filter(
      (e) => allowedIds.has(e.fromNodeId) && allowedIds.has(e.toNodeId),
    );
    const coords = computeAntiOverlapLayout(previewNodes, previewEdges);
    const bounds = computeGraphBounds(coords);
    return { nodes: previewNodes, edges: previewEdges, coords, bounds };
  }, [graphPreviewOpen, graph.nodes, graph.edges]);

  const scrollToSection = (sectionId: string) => {
    setActiveSectionId(sectionId);
    if (typeof document !== 'undefined') {
      const el = document.getElementById(sectionId);
      if (el && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }
  };

  const resolvedExportMarkdown = useMemo(() => {
    if (!activeArtifact) return exportMarkdown ?? '';
    if (
      activeArtifact === artifact &&
      exportMarkdown &&
      exportMarkdown.trim().length > 0
    ) {
      return exportMarkdown;
    }
    return buildFallbackMarkdown(activeArtifact);
  }, [activeArtifact, artifact, exportMarkdown]);

  const handleCopyMarkdown = async () => {
    try {
      await navigator.clipboard?.writeText(resolvedExportMarkdown);
      setCopied(true);
      if (typeof window !== 'undefined') {
        window.setTimeout(() => setCopied(false), 1800);
      }
    } catch {
      // ignore clipboard errors in headless environments
    }
  };

  const activeOutlineItem = useMemo(
    () =>
      activeSectionId
        ? (outline.find((item) => item.id === activeSectionId) ?? null)
        : null,
    [outline, activeSectionId],
  );

  const breadcrumbItems = useMemo<BreadcrumbNode[]>(() => {
    const versionLabel = activeArtifact
      ? `v${versionNo} · ${truncateCompactLabel(activeArtifact.title, 28)}`
      : null;

    if (activeOutlineItem && versionLabel) {
      return [
        {
          id: `artifact-${activeVersionKey}`,
          label: versionLabel,
          onSelect: () => setActiveSectionId(null),
        },
        {
          id: activeOutlineItem.id,
          label: truncateCompactLabel(activeOutlineItem.title, 28),
        },
      ];
    }

    const items: BreadcrumbNode[] = [
      {
        id: 'synthesis-root',
        label: isEn ? 'Synthesis' : '综合成果',
        onSelect: () => setActiveSectionId(null),
      },
    ];
    if (versionLabel) {
      items.push({
        id: `artifact-${activeVersionKey}`,
        label: versionLabel,
      });
    }
    return items;
  }, [isEn, activeArtifact, activeVersionKey, activeOutlineItem, versionNo]);

  if (!activeArtifact) {
    return (
      <div
        data-testid="synthesis-report-empty"
        className="flex-1 lg:h-full lg:min-h-0 fn-paper-card rounded-none bg-[var(--bg)] border-0 shadow-none p-10 flex flex-col items-center justify-center text-center space-y-4"
      >
        <div className="w-10 h-10 mx-auto rounded-[8px] bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[var(--accent-text)] inline-flex items-center justify-center">
          <BookOpen className="w-5 h-5" aria-hidden="true" />
        </div>
        <div className="space-y-1.5 max-w-[46ch] mx-auto">
          <h2 className="font-serif text-[19px] font-semibold text-[var(--ink)]">
            {isEn ? 'No Synthesis Report Yet' : '尚未生成综合研究报告'}
          </h2>
          <p className="text-[14px] text-[var(--ink-secondary)] leading-relaxed">
            {isEn
              ? 'Generate a traceable cross-paper synthesis report grounded in your knowledge graph entities, tensions, and research excerpts.'
              : '基于当前知识图谱的跨文献实体、张力假设与研究摘录，生成可逐句溯源的学术综合研究报告。'}
          </p>
        </div>
        {onGenerateReport && (
          <button
            type="button"
            data-testid="report-generate-btn"
            onClick={onGenerateReport}
            className="h-[36px] px-4 rounded-[6px] border border-[var(--accent-border)] bg-[var(--accent-tint)] hover:bg-[var(--accent-border)] text-[var(--accent-text)] text-[13.5px] font-semibold inline-flex items-center gap-2 cursor-pointer transition-colors"
          >
            <Sparkles className="w-4 h-4" aria-hidden="true" />
            <span>{isEn ? 'Generate Synthesis Report' : '生成综合研究报告'}</span>
          </button>
        )}
      </div>
    );
  }

  const previewNode =
    graph.nodes.find((n) => n.id === previewSelectedNodeId) ??
    graph.nodes[0] ??
    null;

  const sectionCount = activeArtifact.sections?.length ?? outline.length;
  const rawSubtitle = (activeArtifact.subtitle ?? '').trim();
  const isRawEnglishMetadataSubtitle =
    /(?:grounded\s+entit|grounded\s+links?|schema\s+v\d+)/i.test(rawSubtitle);
  const localizedSubtitle = !isEn
    ? !rawSubtitle || isRawEnglishMetadataSubtitle
      ? `研究框架综述 · ${sectionCount} 章节 · 点击蓝色下划线溯源直跳 03 图谱 1 跳邻域`
      : rawSubtitle
    : rawSubtitle ||
      `Research synthesis · ${sectionCount} sections · Click underlined citations to jump to 03 Graph 1-hop`;

  return (
    <div
      data-testid="synthesis-report-workbench"
      className={`flex-1 lg:h-full min-h-0 min-w-0 flex flex-col lg:grid lg:items-stretch gap-0 ${
        graphPreviewOpen
          ? 'lg:grid-cols-[244px_minmax(0,1fr)_256px] xl:grid-cols-[264px_minmax(0,1fr)_328px]'
          : compactSplit
            ? 'lg:grid-cols-[244px_minmax(0,1fr)]'
            : 'lg:grid-cols-[244px_minmax(0,1fr)] xl:grid-cols-[264px_minmax(0,1fr)]'
      }`}
    >
      {/* Left Rail: Full-Height Aligned, Scroll-Pinned Version + Title Header + Inner Scroll Outline */}
      <aside
        aria-label={isEn ? 'Report outline and versions' : '报告大纲与版本导航'}
        data-testid="synthesis-left-rail"
        className="w-full lg:w-[244px] xl:w-[264px] lg:h-full lg:min-h-0 min-w-0 rounded-none bg-[var(--rail-bg)] border-b lg:border-b-0 lg:border-r border-[var(--border)] shadow-none overflow-hidden flex flex-col shrink-0"
      >
        {/* Scroll-Pinned Non-Scrolling Left Rail Header */}
        <div
          data-testid="synthesis-left-rail-header"
          className="px-4 py-3.5 border-b border-[var(--border)] space-y-3 shrink-0 bg-[var(--rail-bg)]"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--ink)]">
              {isEn ? 'Synthesis' : '综合成果'}
            </span>
            <span className="text-[11px] text-[var(--ink-faint)] tabular-nums">
              {versions.length} {isEn ? 'ver' : '版'}
            </span>
          </div>

          <div
            role="group"
            aria-label={isEn ? 'Artifact versions' : '报告版本切换'}
            className="flex flex-wrap gap-1.5"
          >
            {versions.map((ver, idx) => {
              const vNum = ver.versionNo ?? idx + 1;
              const vKey = getReportVersionKey(ver, idx);
              const isSelected = activeVersionKey === vKey;
              return (
                <button
                  key={vKey}
                  type="button"
                  data-testid={`report-version-v${vNum}`}
                  title={ver.title}
                  aria-label={`v${vNum} · ${ver.title}`}
                  aria-pressed={isSelected}
                  onClick={() => {
                    (onSelectVersion ?? setSelectedVersionKey)(idx === latestIndex ? null : vKey);
                    setActiveSectionId(null);
                  }}
                  className={`h-[26px] px-2.5 rounded-[6px] border text-[11.5px] tabular-nums cursor-pointer transition-colors ${
                    isSelected
                      ? 'bg-[var(--accent-tint)] border-[var(--accent-border)] text-[var(--accent-text)] font-semibold'
                      : 'bg-[var(--subtle)] border-[var(--border)] text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle-hover)] font-medium'
                  }`}
                >
                  v{vNum}
                </button>
              );
            })}
          </div>

          <div className="pt-1 flex items-center justify-between text-[12px] font-semibold text-[var(--ink-secondary)]">
            <span>{isEn ? 'Chapter Outline' : '章节大纲'}</span>
            <span className="text-[var(--ink-faint)] tabular-nums">{outline.length}</span>
          </div>
        </div>

        {/* Independently Scrollable Chapter Outline */}
        <nav
          data-testid="synthesis-left-rail-list"
          aria-label={isEn ? 'Report sections outline' : '报告章节大纲'}
          className="flex-1 min-h-0 overflow-y-auto fn-scroll px-2.5 py-2"
        >
          {outline.length === 0 ? (
            <p className="px-2 py-3 text-[12px] text-[var(--ink-secondary)]">
              {isEn ? 'Single-section report' : '单章节综合正文'}
            </p>
          ) : (
            <ul className="space-y-0.5">
              {outline.map((item, idx) => {
                const isActive = activeSectionId === item.id;
                const cleanTitle = stripLeadingSectionNumber(item.title);
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      data-testid={`report-outline-item-${idx}`}
                      onClick={() => scrollToSection(item.id)}
                      className={`w-full text-left px-2.5 py-2 rounded-[6px] text-[13px] leading-snug transition-colors cursor-pointer flex items-baseline gap-1.5 ${
                        item.level === 3 ? 'pl-5' : ''
                      } ${
                        isActive
                          ? 'bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold'
                          : 'text-[var(--ink-secondary)] hover:bg-[var(--subtle)] hover:text-[var(--ink)] font-normal'
                      }`}
                    >
                      <span
                        className={`text-[11px] shrink-0 tabular-nums ${
                          isActive ? 'text-[var(--accent-text)] font-semibold' : 'text-[var(--ink-faint)]'
                        }`}
                      >
                        {String(idx + 1).padStart(2, '0')}
                      </span>
                      <span className="min-w-0 line-clamp-2">{cleanTitle}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </nav>

        {/* Grounding Coverage Footer */}
        <div
          data-testid="synthesis-left-rail-footer"
          className="px-4 py-3 border-t border-[var(--border)] text-[12px] text-[var(--ink-secondary)] shrink-0 bg-[var(--rail-bg)]"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="shrink-0">{isEn ? 'Grounding' : '溯源覆盖'}</span>
            <span className="text-[11.5px] font-medium text-[var(--ink)] tabular-nums truncate">
              {isEn
                ? `${activeArtifact.groundedNodeCount} entities · ${activeArtifact.groundedEdgeCount} links · ${formatSourceSpanCount(sources.length, true)}`
                : `${activeArtifact.groundedNodeCount} 实体 · ${activeArtifact.groundedEdgeCount} 关系 · ${formatSourceSpanCount(sources.length, false)}`}
            </span>
          </div>
        </div>
      </aside>

      {/* Main Widescreen Reading Card (Seamless #FFFFFF Sheet & Biro Prose, Inline Provenance & Refinement) */}
      <section
        aria-label={isEn ? 'Synthesis report reader' : '综合成果报告阅读区'}
        data-testid="synthesis-reading-card"
        className="flex-1 lg:h-full lg:min-h-0 min-w-0 fn-paper-card rounded-none bg-[var(--bg)] border-0 shadow-none overflow-hidden flex flex-col"
      >
        <BreadcrumbDrillBar
          stageStep="04"
          testId="synthesis-breadcrumb-bar"
          items={breadcrumbItems}
          rightSlot={
            <div className="flex items-center gap-1.5 flex-nowrap shrink-0">
              <button
                type="button"
                role="switch"
                aria-checked={graphPreviewOpen}
                data-testid="synthesis-graph-preview-toggle"
                onClick={() => setGraphPreviewOpen((v) => !v)}
                className={`h-[30px] px-2 xl:px-2.5 rounded-[6px] border text-[12px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors shrink-0 ${
                  graphPreviewOpen
                    ? 'bg-[var(--accent-tint)] border-[var(--accent-border)] text-[var(--accent-text)] font-semibold'
                    : 'bg-[var(--subtle)] border-[var(--border)] text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle-hover)]'
                }`}
              >
                <PanelRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span className="xl:hidden">{isEn ? 'Graph' : '图谱预览'}</span>
                <span className="hidden xl:inline">{isEn ? 'Graph Preview' : '图谱侧栏预览'}</span>
              </button>

              <button
                type="button"
                aria-label={copied ? (isEn ? 'Copied' : '已复制') : (isEn ? 'Copy MD' : '复制 MD')}
                title={copied ? (isEn ? 'Copied' : '已复制') : (isEn ? 'Copy MD' : '复制 MD')}
                onClick={() => void handleCopyMarkdown()}
                className="h-[30px] px-2 xl:px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors shrink-0"
              >
                {copied ? (
                  <Check className="w-3.5 h-3.5 text-[var(--success-text)] shrink-0" aria-hidden="true" />
                ) : (
                  <Copy className="w-3.5 h-3.5 text-[var(--ink-secondary)] shrink-0" aria-hidden="true" />
                )}
                <span className="hidden xl:inline">
                  {copied
                    ? isEn
                      ? 'Copied'
                      : '已复制'
                    : isEn
                      ? 'Copy MD'
                      : '复制 MD'}
                </span>
              </button>

              {onOpenGoogleDrive && (
                <button
                  type="button"
                  data-testid="synthesis-save-drive-btn"
                  aria-label="Google Drive"
                  title="Google Drive"
                  onClick={onOpenGoogleDrive}
                  className="h-[30px] px-2 xl:px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors shrink-0"
                >
                  <FolderSync className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
                  <span className="hidden xl:inline">Drive</span>
                </button>
              )}
            </div>
          }
        />

        <article
          key={activeVersionKey}
          className="flex-1 min-h-0 overflow-y-auto fn-scroll px-6 md:px-10 py-8 bg-[var(--bg)] text-[15.5px] md:text-[16px] leading-[1.88] text-[var(--ink-body)]"
        >
          <div className="max-w-[66ch] mx-auto space-y-8">
            {/* Report Title Header */}
            <header className="pb-6 border-b border-[var(--border-subtle)] space-y-2.5">
              <div className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--ink-secondary)]">
                <span className="px-2 py-0.5 rounded-[4px] bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[var(--accent-text)] font-semibold tabular-nums">
                  v{versionNo}
                </span>
                <span className="tabular-nums">
                  {isEn
                    ? `Grounded in ${activeArtifact.groundedNodeCount} canonical entities · ${activeArtifact.groundedEdgeCount} relation links · ${sources.length} sources`
                    : `基于 ${activeArtifact.groundedNodeCount} 个规范实体 · ${activeArtifact.groundedEdgeCount} 条关系溯源 · 覆盖全部 ${sources.length} 份资料`}
                </span>
              </div>
              <h1 className="font-serif text-[26px] md:text-[27px] font-semibold tracking-[-0.025em] text-[var(--ink)] leading-[1.28]">
                {activeArtifact.title}
              </h1>
              {localizedSubtitle && (
                <p className="text-[15px] text-[var(--ink-secondary)] leading-[1.65]">
                  {localizedSubtitle}
                </p>
              )}
            </header>

            {/* Structured Sections OR Markdown Fallback */}
            {activeArtifact.sections && activeArtifact.sections.length > 0 ? (
              <div className="space-y-8 text-[15.5px] md:text-[16px] leading-[1.88] text-[var(--ink-body)]">
                {activeArtifact.sections.map((sec, idx) => {
                  const sectionDomId = `report-section-${idx}`;
                  const inlineRefs = extractInlineGraphRefIds(
                    `${sec.heading}\n${sec.takeaway}\n${sec.body}`,
                    graphRefs,
                  );
                  const mergedNodeIds = Array.from(
                    new Set([...sec.citedNodeIds, ...inlineRefs.nodeIds]),
                  );
                  const mergedEdgeIds = Array.from(
                    new Set([...sec.citedEdgeIds, ...inlineRefs.edgeIds]),
                  );

                  const citedNodes = mergedNodeIds
                    .map((id) => nodeMap.get(id))
                    .filter((n): n is NonNullable<typeof n> => Boolean(n))
                    .slice(0, 8);
                  const citedEdges = mergedEdgeIds
                    .map((id) => edgeMap.get(id))
                    .filter((e): e is NonNullable<typeof e> => Boolean(e))
                    .slice(0, 8);
                  const validSliceIdSet =
                    sliceMap.size > 0 ? new Set(sliceMap.keys()) : undefined;
                  const citedSliceIds = Array.from(
                    new Set([
                      ...extractSliceCitationIds(`${sec.heading}\n${sec.takeaway}\n${sec.body}`, {
                        orderedSlices: slices.length > 0 ? slices : undefined,
                        validSliceIds: validSliceIdSet,
                      }),
                      ...citedEdges.flatMap((e) => e.sliceIds).slice(0, 4),
                    ]),
                  ).filter((sid) =>
                    sliceMap.size > 0
                      ? sliceMap.has(sid)
                      : /^(?:[A-Za-z0-9]{1,16}-)?SLC-\d+$/.test(sid),
                  );

                  const cleanHeading = stripLeadingSectionNumber(sec.heading);

                  return (
                    <section
                      key={`${activeVersionKey}-${sectionDomId}`}
                      id={sectionDomId}
                      data-testid={`report-section-${idx}`}
                      className="space-y-4 pb-7 border-b border-[var(--border-subtle)] last:border-b-0"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <h2 className="font-serif text-[19px] font-semibold text-[var(--ink)] leading-[1.38]">
                          <span className="text-[13px] font-semibold text-[var(--accent-text)] mr-2 tabular-nums">
                            {String(idx + 1).padStart(2, '0')}
                          </span>
                          <InlineAcademicText
                            text={cleanHeading}
                            onClickSliceCitation={onInspectSlice}
                            graphRefs={graphRefs}
                            onClickGraphRef={onTraceGraphItem}
                          />
                        </h2>

                        {onRequestSectionRefinement && (
                          <button
                            type="button"
                            data-testid={`report-refine-section-${idx}`}
                            onClick={() =>
                              onRequestSectionRefinement(
                                activeArtifact,
                                idx,
                                cleanHeading,
                              )
                            }
                            className="h-[28px] px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] hover:border-[var(--border-hover)] text-[12px] font-medium text-[var(--accent-text)] inline-flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors"
                          >
                            <Wand2 className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>{isEn ? 'Refine Section' : '定向精修'}</span>
                          </button>
                        )}
                      </div>

                      {sec.takeaway && (
                        <blockquote className="font-serif border-l-2 border-[var(--accent)] bg-transparent pl-4 py-1 text-[15.5px] font-normal text-[var(--ink-body)] leading-[1.72]">
                          <InlineAcademicText
                            text={sec.takeaway}
                            onClickSliceCitation={onInspectSlice}
                            graphRefs={graphRefs}
                            onClickGraphRef={onTraceGraphItem}
                          />
                        </blockquote>
                      )}

                      <AcademicProse
                        content={sec.body}
                        idPrefix={`${activeVersionKey}-sec-${idx}`}
                        onClickSliceCitation={onInspectSlice}
                        graphRefs={graphRefs}
                        onClickGraphRef={onTraceGraphItem}
                      />

                      {/* Traceable Evidence Linkage Bar: Entities, Tensions & [SLC-*] Citations */}
                      {(citedNodes.length > 0 ||
                        citedEdges.length > 0 ||
                        citedSliceIds.length > 0) && (
                        <div className="pt-2.5 flex flex-wrap items-center gap-1.5">
                          {citedNodes.map((node) => (
                            <button
                              key={node.id}
                              type="button"
                              onClick={() => onTraceGraphItem(node.id)}
                              className="h-[26px] px-2 rounded-[4px] border border-[var(--border)] bg-[var(--subtle)] hover:bg-[var(--subtle-hover)] hover:border-[var(--border-hover)] text-[12px] text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer transition-colors"
                            >
                              <Network
                                className="w-3 h-3 text-[var(--accent-text)]"
                                aria-hidden="true"
                              />
                              <span>{node.name}</span>
                            </button>
                          ))}

                          {citedEdges.map((edge) => {
                            const nature = resolveCanonicalEdgeNature(edge);
                            const isTension =
                              nature === 'tension' || nature === 'hypothesis';
                            return (
                              <button
                                key={edge.id}
                                type="button"
                                onClick={() => onTraceGraphItem(edge.id)}
                                className={`h-[26px] px-2 rounded-[4px] border text-[12px] inline-flex items-center gap-1 cursor-pointer transition-colors ${
                                  isTension
                                    ? 'border-[var(--border)] border-l-2 border-l-[var(--tension)] bg-transparent hover:bg-[var(--subtle)] text-[var(--tension-text)]'
                                    : 'border-[var(--border)] bg-[var(--subtle)] hover:bg-[var(--subtle-hover)] hover:border-[var(--border-hover)] text-[var(--ink-secondary)] hover:text-[var(--ink)]'
                                }`}
                              >
                                {isTension && (
                                  <AlertTriangle
                                    className="w-3 h-3 shrink-0"
                                    aria-hidden="true"
                                  />
                                )}
                                <span>
                                  {edge.fromName} → {edge.relationLabel} → {edge.toName}
                                </span>
                              </button>
                            );
                          })}

                          {onInspectSlice &&
                            citedSliceIds.slice(0, 6).map((sid) => (
                              <button
                                key={sid}
                                type="button"
                                onClick={() => onInspectSlice(sid)}
                                className="h-[26px] px-2 rounded-[6px] border border-[var(--accent-border)] bg-[var(--accent-tint)] hover:bg-[var(--accent-border)]/70 text-[var(--accent-text)] text-[11.5px] font-medium tabular-nums inline-flex items-center gap-1 cursor-pointer transition-colors"
                              >
                                <FileText className="w-3 h-3" aria-hidden="true" />
                                <span>{formatExcerptChipLabel(sid, isEn)}</span>
                                <ExternalLink className="w-2.5 h-2.5" aria-hidden="true" />
                              </button>
                            ))}
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
            ) : activeArtifact.markdownContent ? (
              <AcademicProse
                content={activeArtifact.markdownContent}
                idPrefix={`${activeVersionKey}-full-md`}
                onClickSliceCitation={onInspectSlice}
                graphRefs={graphRefs}
                onClickGraphRef={onTraceGraphItem}
              />
            ) : null}
          </div>
        </article>

        {/* Quiet Footer */}
        <div
          data-testid="synthesis-card-footer"
          className="px-5 py-2.5 border-t border-[var(--border-subtle)] bg-[var(--bg)] flex flex-wrap items-center justify-between gap-2 text-[12px] text-[var(--ink-secondary)] shrink-0"
        >
          <span className="tabular-nums">
            {isEn
              ? `${outline.length} sections · v${versionNo}`
              : `${outline.length} 个章节 · 第 v${versionNo} 版`}
          </span>
          <span className="tabular-nums">
            {isEn
              ? `Research synthesis · ${outline.length} sections · Click underlined citations to jump to 03 Graph 1-hop`
              : `研究框架综述 · ${outline.length} 章节 · 点击蓝色下划线溯源直跳 03 图谱 1 跳邻域`}
          </span>
        </div>
      </section>

      {/* Optional Sidebar Graph Preview Drawer (stays within 04 Synthesis without switching tab) */}
      {graphPreviewOpen && (
        <aside
          aria-label={isEn ? 'Associated Graph Sidebar Preview' : '关联知识图谱侧栏预览'}
          data-testid="synthesis-graph-preview-panel"
          className="w-full lg:h-full lg:min-h-0 min-w-0 rounded-none bg-[var(--rail-bg)] border-t lg:border-t-0 lg:border-l border-[var(--border)] shadow-none overflow-hidden flex flex-col shrink-0 fn-reveal"
        >
          <div className="px-3.5 py-3 border-b border-[var(--border)] flex items-center justify-between gap-2 shrink-0 bg-[var(--rail-bg)]">
            <div className="flex items-center gap-1.5 min-w-0">
              <Network className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
              <span className="text-[13px] font-semibold text-[var(--ink)] truncate">
                {isEn ? 'Graph Preview' : '关联图谱预览'}
              </span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                data-testid="synthesis-preview-open-stage03"
                onClick={() =>
                  onTraceGraphItem(previewNode?.id ?? graph.nodes[0]?.id ?? '')
                }
                className="h-[24px] px-2 rounded-[4px] bg-[var(--subtle)] border border-[var(--border)] text-[var(--ink)] text-[11px] font-medium hover:bg-[var(--subtle-hover)] cursor-pointer transition-colors"
              >
                {isEn ? 'Open 03' : '在 03 探索'}
              </button>
              <button
                type="button"
                onClick={() => setGraphPreviewOpen(false)}
                aria-label={isEn ? 'Close graph preview' : '关闭图谱预览'}
                className="h-6 w-6 rounded-[4px] inline-flex items-center justify-center text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="p-3 border-b border-[var(--border)] shrink-0">
            {previewGraphLayout ? (
              <div className="rounded-[6px] border border-[var(--border)] studio-dot-grid overflow-hidden h-[200px]">
                <svg
                  role="img"
                  aria-label={isEn ? 'Compact knowledge graph preview' : '关联知识图谱缩略预览'}
                  viewBox={`${previewGraphLayout.bounds.minX} ${previewGraphLayout.bounds.minY} ${previewGraphLayout.bounds.width} ${previewGraphLayout.bounds.height}`}
                  className="w-full h-full block"
                >
                  {previewGraphLayout.edges.map((edge) => {
                    const p1 = previewGraphLayout.coords.get(edge.fromNodeId);
                    const p2 = previewGraphLayout.coords.get(edge.toNodeId);
                    if (!p1 || !p2) return null;
                    const nature = resolveCanonicalEdgeNature(edge);
                    const isTension = nature === 'tension' || nature === 'hypothesis';
                    return (
                      <line
                        key={edge.id}
                        x1={p1.x}
                        y1={p1.y}
                        x2={p2.x}
                        y2={p2.y}
                        stroke={
                          isTension
                            ? isDark
                              ? '#F59E0B'
                              : '#C27803'
                            : isDark
                              ? '#7E848E'
                              : '#70757E'
                        }
                        strokeWidth={isTension ? 2 : 1.5}
                        strokeDasharray={isTension ? '5 4' : undefined}
                      />
                    );
                  })}
                  {previewGraphLayout.nodes.map((node) => {
                    const pt = previewGraphLayout.coords.get(node.id);
                    if (!pt) return null;
                    const style =
                      entityPalette[node.color] ?? entityPalette.teal;
                    const active = previewNode?.id === node.id;
                    return (
                      <g
                        key={node.id}
                        onClick={() => setPreviewSelectedNodeId(node.id)}
                        className="cursor-pointer"
                      >
                        <circle
                          cx={pt.x}
                          cy={pt.y}
                          r={active ? 16 : 12}
                          fill={active ? style.strokeHex : style.fill}
                          stroke={style.strokeHex}
                          strokeWidth={2}
                        />
                        <text
                          x={pt.x}
                          y={pt.y + 24}
                          textAnchor="middle"
                          fontSize={12}
                          fontWeight={600}
                          fill={isDark ? '#F3F5F8' : '#111318'}
                        >
                          {truncateCompactLabel(node.name, 10)}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>
            ) : (
              <p className="text-[12.5px] text-[var(--ink-secondary)] py-4 text-center">
                {isEn ? 'No graph entities yet.' : '暂无关联图谱实体。'}
              </p>
            )}
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto fn-scroll p-3 space-y-2">
            {previewNode && (
              <div className="rounded-[6px] border border-[var(--border)] bg-[var(--surface)] p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[13px] font-semibold text-[var(--ink)] truncate">
                    {previewNode.name}
                  </span>
                  <button
                    type="button"
                    onClick={() => onTraceGraphItem(previewNode.id)}
                    className="text-[11.5px] font-medium text-[var(--accent-text)] hover:underline shrink-0 cursor-pointer"
                  >
                    {isEn ? 'Focus 1-Hop →' : '聚焦 1 跳 →'}
                  </button>
                </div>
                {onInspectSlice && previewNode.sliceIds.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {previewNode.sliceIds.slice(0, 4).map((sid) => (
                      <button
                        key={sid}
                        type="button"
                        onClick={() => onInspectSlice(sid)}
                        className="px-2 py-0.5 rounded-[6px] border border-[var(--accent-border)] bg-[var(--accent-tint)] text-[var(--accent-text)] text-[11px] font-medium tabular-nums hover:bg-[var(--accent-border)]/70 cursor-pointer transition-colors"
                      >
                        {formatExcerptChipLabel(sid, isEn)}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="space-y-0.5">
              {graph.nodes.slice(0, 12).map((node) => {
                const selected = previewNode?.id === node.id;
                return (
                  <button
                    key={node.id}
                    type="button"
                    onClick={() => setPreviewSelectedNodeId(node.id)}
                    className={`w-full px-2.5 py-1.5 rounded-[6px] flex items-center justify-between gap-2 text-left text-[12.5px] transition-colors cursor-pointer ${
                      selected
                        ? 'bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold'
                        : 'hover:bg-[var(--subtle)] text-[var(--ink-secondary)] hover:text-[var(--ink)]'
                    }`}
                  >
                    <span className="truncate">{node.name}</span>
                    <span
                      className={`text-[11px] tabular-nums shrink-0 ${
                        selected ? 'text-[var(--accent-text)] font-medium' : 'text-[var(--ink-faint)]'
                      }`}
                    >
                      {formatSourceSpanCount(node.sourceIds.length, isEn)}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </aside>
      )}
    </div>
  );
}

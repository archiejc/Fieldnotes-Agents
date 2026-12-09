import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  Copy,
  Download,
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
import { downloadArtifactMarkdown } from '../api/client';
import {
  extractSliceCitationIds,
  getAvailableArtifactVersions,
  getReportVersionKey,
  parseReportOutline,
} from '../domain/reportHelpers';
import {
  computeAntiOverlapLayout,
  computeGraphBounds,
  resolveCanonicalEdgeNature,
} from '../domain/graphLayout';
import type { DerivedKnowledgeGraph } from '../domain/workspace';
import { useLocale } from '../domain/i18n';
import {
  AcademicProse,
  InlineAcademicText,
  extractInlineGraphRefIds,
  type GraphRefLookupItem,
} from './AcademicContent';
import { BreadcrumbDrillBar, type BreadcrumbNode } from './BreadcrumbDrillBar';

export interface SynthesisReportWorkbenchProps {
  projectId?: string;
  artifact: GeneratedArtifact | null;
  artifactHistory?: GeneratedArtifact[];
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

  const versions = useMemo(
    () => getAvailableArtifactVersions(artifact, artifactHistory),
    [artifact, artifactHistory],
  );

  const [selectedVersionKey, setSelectedVersionKey] = useState<string | null>(
    null,
  );
  const [activeSectionId, setActiveSectionId] = useState<string | null>(null);
  const [graphPreviewOpen, setGraphPreviewOpen] = useState<boolean>(
    defaultGraphPreviewOpen,
  );
  const [previewSelectedNodeId, setPreviewSelectedNodeId] = useState<string | null>(
    null,
  );
  const [copied, setCopied] = useState(false);
  const prevLatestKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (defaultGraphPreviewOpen) {
      setGraphPreviewOpen(true);
    }
  }, [defaultGraphPreviewOpen]);

  useEffect(() => {
    if (versions.length === 0) {
      setSelectedVersionKey(null);
      prevLatestKeyRef.current = null;
      return;
    }
    const latest = versions[versions.length - 1]!;
    const latestKey = getReportVersionKey(latest, versions.length - 1);
    const prevLatestKey = prevLatestKeyRef.current;
    prevLatestKeyRef.current = latestKey;

    setSelectedVersionKey((prev) => {
      if (!prev) return latestKey;
      const stillExists = versions.some(
        (v, idx) => getReportVersionKey(v, idx) === prev,
      );
      if (!stillExists) return latestKey;
      if (prevLatestKey && prev === prevLatestKey && latestKey !== prevLatestKey) {
        return latestKey;
      }
      return prev;
    });
  }, [versions]);

  const activeArtifact = useMemo(() => {
    if (versions.length === 0) return artifact;
    if (selectedVersionKey) {
      const found = versions.find(
        (v, idx) => getReportVersionKey(v, idx) === selectedVersionKey,
      );
      if (found) return found;
    }
    return versions[versions.length - 1] ?? artifact;
  }, [versions, selectedVersionKey, artifact]);

  const activeVersionKey = activeArtifact
    ? getReportVersionKey(activeArtifact, Math.max(0, versions.length - 1))
    : 'none';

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

  const handleExportReport = () => {
    if (!activeArtifact) return;
    const baseTitle = exportTitle || activeArtifact.title || 'fieldnotes-synthesis';
    const slug = baseTitle
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/gi, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);
    const filename = `${slug || 'fieldnotes-synthesis'}-v${activeArtifact.versionNo ?? 1}.md`;
    void downloadArtifactMarkdown(
      projectId ?? '',
      activeArtifact.id,
      resolvedExportMarkdown,
      filename,
    );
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
      ? `v${activeArtifact.versionNo ?? 1} · ${truncateCompactLabel(activeArtifact.title, 28)}`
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
  }, [isEn, activeArtifact, activeVersionKey, activeOutlineItem]);

  if (!activeArtifact) {
    return (
      <div
        data-testid="synthesis-report-empty"
        className="flex-1 lg:h-full min-h-0 fn-paper-card rounded-[20px] bg-[#FFFFFF] border border-[rgba(29,37,48,0.11)] shadow-none p-10 flex flex-col items-center justify-center text-center space-y-4"
      >
        <div className="w-10 h-10 mx-auto rounded-[10px] bg-[#F6F5F1] border border-[rgba(29,37,48,0.11)] text-[#1D2530] inline-flex items-center justify-center">
          <BookOpen className="w-5 h-5" aria-hidden="true" />
        </div>
        <div className="space-y-1.5 max-w-[46ch] mx-auto">
          <h2 className="text-[18px] font-semibold text-[#1D2530]">
            {isEn ? 'No Synthesis Report Yet' : '尚未生成综合研究报告'}
          </h2>
          <p className="text-[14px] text-[#4E5663] leading-relaxed">
            {isEn
              ? 'Generate a traceable cross-paper synthesis report grounded in your knowledge graph entities, tensions, and [SLC-*] evidence slices.'
              : '基于当前知识图谱的跨文献实体、张力假设与 [SLC-*] 证据切片，生成可逐句溯源的学术综合研究报告。'}
          </p>
        </div>
        {onGenerateReport && (
          <button
            type="button"
            data-testid="report-generate-btn"
            onClick={onGenerateReport}
            className="h-[36px] px-4 rounded-[10px] bg-[#1D2530] hover:bg-[#2A3442] text-[#FFFFFF] text-[13.5px] font-semibold inline-flex items-center gap-2 cursor-pointer transition-colors"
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

  return (
    <div
      data-testid="synthesis-report-workbench"
      className={`flex-1 lg:h-full min-h-0 min-w-0 flex flex-col lg:grid lg:items-stretch gap-4 xl:gap-5 ${
        graphPreviewOpen
          ? 'lg:grid-cols-[204px_minmax(0,1fr)_256px] xl:grid-cols-[248px_minmax(0,1fr)_336px]'
          : compactSplit
            ? 'lg:grid-cols-[212px_minmax(0,1fr)]'
            : 'lg:grid-cols-[236px_minmax(0,1fr)] xl:grid-cols-[280px_minmax(0,1fr)]'
      }`}
    >
      {/* Left Rail: Full-Height Aligned, Fixed Non-Scrolling Version + Title Header + Inner Scroll Outline */}
      <aside
        aria-label={isEn ? 'Report outline and versions' : '报告大纲与版本导航'}
        data-testid="synthesis-left-rail"
        className="lg:h-full min-h-0 min-w-0 fn-paper-card rounded-[20px] bg-[#FFFFFF] border border-[rgba(29,37,48,0.11)] shadow-none overflow-hidden flex flex-col shrink-0"
      >
        {/* Fixed Non-Scrolling Left Rail Header */}
        <div
          data-testid="synthesis-left-rail-header"
          className="px-4 py-3.5 border-b border-[rgba(29,37,48,0.08)] space-y-3 shrink-0 bg-[#FFFFFF]"
        >
          <div className="flex items-center justify-between gap-2">
            <h1 className="text-[16px] font-semibold tracking-[-0.02em] text-[#1D2530]">
              {isEn ? 'Synthesis' : '综合成果'}
            </h1>
            <span className="font-mono text-[11px] text-[#525A66] tabular-nums">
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
                  aria-pressed={isSelected}
                  onClick={() => {
                    setSelectedVersionKey(vKey);
                    setActiveSectionId(null);
                  }}
                  className={`h-[26px] px-2.5 rounded-[7px] border font-mono text-[11.5px] cursor-pointer transition-colors ${
                    isSelected
                      ? 'bg-[#1D2530] border-[#1D2530] text-[#FFFFFF] font-semibold'
                      : 'bg-[#F6F5F1] border-[rgba(29,37,48,0.08)] text-[#4E5663] hover:text-[#1D2530] font-medium'
                  }`}
                >
                  v{vNum}
                </button>
              );
            })}
          </div>

          <div className="pt-1 flex items-center justify-between text-[12px] font-semibold text-[#4E5663]">
            <span>{isEn ? 'Chapter Outline' : '章节大纲'}</span>
            <span className="font-mono text-[#525A66] tabular-nums">{outline.length}</span>
          </div>
        </div>

        {/* Independently Scrollable Chapter Outline */}
        <nav
          aria-label={isEn ? 'Report sections outline' : '报告章节大纲'}
          className="flex-1 min-h-0 overflow-y-auto fn-scroll px-3 py-2.5"
        >
          {outline.length === 0 ? (
            <p className="px-2 py-3 text-[12px] text-[#4E5663]">
              {isEn ? 'Single-section report' : '单章节综合正文'}
            </p>
          ) : (
            <ul className="space-y-0.5">
              {outline.map((item, idx) => {
                const isActive = activeSectionId === item.id;
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      data-testid={`report-outline-item-${idx}`}
                      onClick={() => scrollToSection(item.id)}
                      className={`w-full text-left px-2.5 py-2 rounded-[9px] text-[13px] leading-snug transition-colors cursor-pointer ${
                        item.level === 3 ? 'pl-5' : ''
                      } ${
                        isActive
                          ? 'bg-[#F6F5F1] text-[#1D2530] font-semibold'
                          : 'text-[#4E5663] hover:bg-[#F6F5F1] hover:text-[#1D2530]'
                      }`}
                    >
                      <span className="font-mono text-[11px] text-[#525A66] mr-1.5 tabular-nums">
                        {String(idx + 1).padStart(2, '0')}
                      </span>
                      <span>{item.title}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </nav>

        {/* Grounding Stats Footer */}
        <div
          data-testid="synthesis-left-rail-footer"
          className="px-4 py-3 border-t border-[rgba(29,37,48,0.08)] text-[12px] text-[#4E5663] space-y-1 shrink-0 bg-[#FFFFFF]"
        >
          <div className="flex items-center justify-between">
            <span>{isEn ? 'Grounded entities' : '溯源实体'}</span>
            <span className="font-mono font-medium text-[#1D2530] tabular-nums">
              {activeArtifact.groundedNodeCount}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span>{isEn ? 'Grounded relations' : '溯源关系'}</span>
            <span className="font-mono font-medium text-[#1D2530] tabular-nums">
              {activeArtifact.groundedEdgeCount}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span>{isEn ? 'Corpus sources' : '文献来源'}</span>
            <span className="font-mono font-medium text-[#1D2530] tabular-nums">
              {sources.length}
            </span>
          </div>
        </div>
      </aside>

      {/* Main Widescreen Reading Card (16px Body Prose, Inline Provenance, Refinement & Export) */}
      <section
        aria-label={isEn ? 'Synthesis report reader' : '综合成果报告阅读区'}
        data-testid="synthesis-reading-card"
        className="flex-1 lg:h-full min-h-0 min-w-0 fn-paper-card rounded-[20px] bg-[#FFFFFF] border border-[rgba(29,37,48,0.11)] shadow-none overflow-hidden flex flex-col"
      >
        <BreadcrumbDrillBar
          stageStep="04"
          testId="synthesis-breadcrumb-bar"
          items={breadcrumbItems}
          rightSlot={
            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                role="switch"
                aria-checked={graphPreviewOpen}
                data-testid="synthesis-graph-preview-toggle"
                onClick={() => setGraphPreviewOpen((v) => !v)}
                className={`h-[30px] px-2.5 rounded-[10px] border text-[12px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors ${
                  graphPreviewOpen
                    ? 'bg-[#1D2530] border-[#1D2530] text-[#FFFFFF]'
                    : 'bg-[#F6F5F1] border-[rgba(29,37,48,0.08)] text-[#4E5663] hover:text-[#1D2530]'
                }`}
              >
                <PanelRight className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{isEn ? 'Graph Preview' : '图谱侧栏预览'}</span>
              </button>

              <button
                type="button"
                onClick={() => void handleCopyMarkdown()}
                className="h-[30px] px-2.5 rounded-[10px] border border-[rgba(29,37,48,0.11)] bg-[#FFFFFF] hover:bg-[#F6F5F1] text-[12px] font-medium text-[#1D2530] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors"
              >
                {copied ? (
                  <Check className="w-3.5 h-3.5 text-[#1F6A4A]" aria-hidden="true" />
                ) : (
                  <Copy className="w-3.5 h-3.5 text-[#4E5663]" aria-hidden="true" />
                )}
                <span className="hidden sm:inline">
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
                  onClick={onOpenGoogleDrive}
                  className="h-[30px] px-2.5 rounded-[10px] border border-[rgba(29,37,48,0.11)] bg-[#FFFFFF] hover:bg-[#F6F5F1] text-[12px] font-medium text-[#1D2530] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors"
                >
                  <FolderSync className="w-3.5 h-3.5 text-[#2C5877]" aria-hidden="true" />
                  <span className="hidden sm:inline">Drive</span>
                </button>
              )}

              <button
                type="button"
                data-testid="synthesis-export-report-btn"
                onClick={handleExportReport}
                className="h-[30px] px-3 rounded-[10px] bg-[#1D2530] hover:bg-[#2A3442] text-[#FFFFFF] text-[12px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{isEn ? 'Export Report' : '导出报告'}</span>
              </button>
            </div>
          }
        />

        <article
          key={activeVersionKey}
          className="flex-1 min-h-0 overflow-y-auto fn-scroll px-6 md:px-10 py-7 bg-[#FFFFFF] text-[16px] leading-[1.75] text-[#1D2530]"
        >
          <div className="max-w-[70ch] mx-auto space-y-7">
            {/* Report Title Header */}
            <header className="pb-5 border-b border-[rgba(29,37,48,0.08)] space-y-2">
              <div className="flex flex-wrap items-center gap-2 text-[12px] font-mono text-[#525A66]">
                <span className="px-2 py-0.5 rounded-[6px] bg-[#F6F5F1] border border-[rgba(29,37,48,0.11)] text-[#1D2530] font-semibold">
                  v{activeArtifact.versionNo ?? 1}
                </span>
                <span>
                  {isEn
                    ? `Grounded in ${activeArtifact.groundedNodeCount} entities · ${activeArtifact.groundedEdgeCount} relations`
                    : `基于 ${activeArtifact.groundedNodeCount} 个实体 · ${activeArtifact.groundedEdgeCount} 条关系溯源`}
                </span>
              </div>
              <h2 className="text-[24px] md:text-[26px] font-semibold tracking-[-0.025em] text-[#1D2530] leading-[1.25]">
                {activeArtifact.title}
              </h2>
              {activeArtifact.subtitle && (
                <p className="text-[15.5px] text-[#4E5663] leading-[1.6]">
                  {activeArtifact.subtitle}
                </p>
              )}
            </header>

            {/* Structured Sections OR Markdown Fallback */}
            {activeArtifact.sections && activeArtifact.sections.length > 0 ? (
              <div className="space-y-8 text-[16px] leading-[1.75]">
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
                  const citedSliceIds = Array.from(
                    new Set([
                      ...extractSliceCitationIds(`${sec.takeaway}\n${sec.body}`),
                      ...citedEdges.flatMap((e) => e.sliceIds).slice(0, 4),
                    ]),
                  ).filter((sid) => sliceMap.has(sid) || /^(?:SLC|SL)-/.test(sid));

                  return (
                    <section
                      key={`${activeVersionKey}-${sectionDomId}`}
                      id={sectionDomId}
                      data-testid={`report-section-${idx}`}
                      className="space-y-3.5 pb-6 border-b border-[rgba(29,37,48,0.08)] last:border-b-0"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <h3 className="text-[19px] font-semibold text-[#1D2530] leading-[1.35]">
                          <span className="font-mono text-[13px] text-[#2C5877] mr-2">
                            {String(idx + 1).padStart(2, '0')}
                          </span>
                          <InlineAcademicText
                            text={sec.heading}
                            onClickSliceCitation={onInspectSlice}
                            graphRefs={graphRefs}
                            onClickGraphRef={onTraceGraphItem}
                          />
                        </h3>

                        {onRequestSectionRefinement && (
                          <button
                            type="button"
                            data-testid={`report-refine-section-${idx}`}
                            onClick={() =>
                              onRequestSectionRefinement(
                                activeArtifact,
                                idx,
                                sec.heading,
                              )
                            }
                            className="h-[28px] px-2.5 rounded-[8px] border border-[rgba(29,37,48,0.11)] bg-[#FFFFFF] hover:bg-[#F6F5F1] hover:border-[rgba(29,37,48,0.22)] text-[12px] font-medium text-[#2C5877] inline-flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors"
                          >
                            <Wand2 className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>{isEn ? 'Refine Section' : '定向精修'}</span>
                          </button>
                        )}
                      </div>

                      {sec.takeaway && (
                        <div className="border-l-2 border-[#1D2530] bg-[#F8F7F4] px-4 py-3 rounded-r-[10px] text-[15.5px] font-medium text-[#1D2530] leading-[1.6]">
                          <InlineAcademicText
                            text={sec.takeaway}
                            onClickSliceCitation={onInspectSlice}
                            graphRefs={graphRefs}
                            onClickGraphRef={onTraceGraphItem}
                          />
                        </div>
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
                              className="h-[27px] px-2 rounded-[7px] border border-[rgba(29,37,48,0.11)] bg-[#F6F5F1] hover:bg-[#EFECE5] hover:border-[rgba(29,37,48,0.22)] text-[12px] text-[#1D2530] inline-flex items-center gap-1 cursor-pointer transition-colors"
                            >
                              <Network
                                className="w-3 h-3 text-[#2C5877]"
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
                                className={`h-[27px] px-2 rounded-[7px] border text-[12px] inline-flex items-center gap-1 cursor-pointer transition-colors ${
                                  isTension
                                    ? 'border-[#E8CEA3] bg-[#FEF6E7] text-[#B45309] hover:bg-[#FCECC8]'
                                    : 'border-[rgba(29,37,48,0.11)] bg-[#F6F5F1] hover:bg-[#EFECE5] hover:border-[rgba(29,37,48,0.22)] text-[#4E5663] hover:text-[#1D2530]'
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
                                className="h-[27px] px-2 rounded-[7px] border border-[#C5D5E0] bg-[#EBF1F5] hover:bg-[#DCE7EF] text-[#2C5877] font-mono text-[11.5px] inline-flex items-center gap-1 cursor-pointer transition-colors"
                              >
                                <FileText className="w-3 h-3" aria-hidden="true" />
                                <span>{sid}</span>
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
          className="px-4 py-2.5 border-t border-[rgba(29,37,48,0.08)] bg-[#FFFFFF] flex flex-wrap items-center justify-between gap-2 text-[12px] text-[#525A66] shrink-0"
        >
          <span className="font-mono tabular-nums">
            {isEn
              ? `${outline.length} sections · v${activeArtifact.versionNo ?? 1}`
              : `${outline.length} 个章节 · 第 v${activeArtifact.versionNo ?? 1} 版`}
          </span>
          <span className="font-mono tabular-nums">
            {isEn
              ? `16px academic prose · Click entity chips to trace 1-hop neighborhood`
              : `16px 宽屏正文 · 点击图谱溯源芯片可跳回 03 并聚焦 1 跳邻域`}
          </span>
        </div>
      </section>

      {/* Optional Sidebar Graph Preview Drawer (stays within 04 Synthesis without switching tab) */}
      {graphPreviewOpen && (
        <aside
          aria-label={isEn ? 'Associated Graph Sidebar Preview' : '关联知识图谱侧栏预览'}
          data-testid="synthesis-graph-preview-panel"
          className="lg:h-full min-h-0 min-w-0 fn-paper-card rounded-[20px] bg-[#FFFFFF] border border-[rgba(29,37,48,0.11)] shadow-none overflow-hidden flex flex-col shrink-0 fn-reveal"
        >
          <div className="px-3.5 py-3 border-b border-[rgba(29,37,48,0.08)] flex items-center justify-between gap-2 shrink-0 bg-[#FFFFFF]">
            <div className="flex items-center gap-1.5 min-w-0">
              <Network className="w-3.5 h-3.5 text-[#2C5877] shrink-0" aria-hidden="true" />
              <span className="text-[13px] font-semibold text-[#1D2530] truncate">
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
                className="h-[24px] px-2 rounded-[6px] bg-[#F6F5F1] border border-[rgba(29,37,48,0.08)] text-[#1D2530] text-[11px] font-medium hover:bg-[#EFECE5] cursor-pointer transition-colors"
              >
                {isEn ? 'Open 03' : '在 03 探索'}
              </button>
              <button
                type="button"
                onClick={() => setGraphPreviewOpen(false)}
                aria-label={isEn ? 'Close graph preview' : '关闭图谱预览'}
                className="h-6 w-6 rounded-[6px] inline-flex items-center justify-center text-[#525A66] hover:text-[#1D2530] hover:bg-[#F6F5F1] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="p-3 border-b border-[rgba(29,37,48,0.08)] shrink-0">
            {previewGraphLayout ? (
              <div className="rounded-[12px] border border-[rgba(29,37,48,0.11)] studio-dot-grid overflow-hidden h-[200px]">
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
                        stroke={isTension ? '#F59E0B' : '#8A94A3'}
                        strokeWidth={isTension ? 2 : 1.5}
                        strokeDasharray={isTension ? '5 4' : undefined}
                      />
                    );
                  })}
                  {previewGraphLayout.nodes.map((node) => {
                    const pt = previewGraphLayout.coords.get(node.id);
                    if (!pt) return null;
                    const style =
                      ENTITY_COLOR_STYLES[node.color] ?? ENTITY_COLOR_STYLES.teal;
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
                          fill="#1D2530"
                        >
                          {truncateCompactLabel(node.name, 10)}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>
            ) : (
              <p className="text-[12.5px] text-[#4E5663] py-4 text-center">
                {isEn ? 'No graph entities yet.' : '暂无关联图谱实体。'}
              </p>
            )}
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto fn-scroll p-3 space-y-2">
            {previewNode && (
              <div className="rounded-[12px] border border-[rgba(29,37,48,0.11)] bg-[#F6F5F1] p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[13px] font-semibold text-[#1D2530] truncate">
                    {previewNode.name}
                  </span>
                  <button
                    type="button"
                    onClick={() => onTraceGraphItem(previewNode.id)}
                    className="text-[11.5px] font-medium text-[#2C5877] hover:underline shrink-0 cursor-pointer"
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
                        className="px-2 py-0.5 rounded-[5px] border border-[#C5D5E0] bg-[#EBF1F5] text-[#2C5877] font-mono text-[11px] hover:bg-[#DCE7EF] cursor-pointer"
                      >
                        {sid}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="space-y-1">
              {graph.nodes.slice(0, 12).map((node) => {
                const selected = previewNode?.id === node.id;
                return (
                  <button
                    key={node.id}
                    type="button"
                    onClick={() => setPreviewSelectedNodeId(node.id)}
                    className={`w-full px-2.5 py-1.5 rounded-[8px] flex items-center justify-between gap-2 text-left text-[12.5px] transition-colors cursor-pointer ${
                      selected
                        ? 'bg-[#F6F5F1] text-[#1D2530] font-semibold'
                        : 'hover:bg-[#F6F5F1] text-[#4E5663] hover:text-[#1D2530]'
                    }`}
                  >
                    <span className="truncate">{node.name}</span>
                    <span className="font-mono text-[11px] text-[#525A66] shrink-0">
                      {node.sourceIds.length}p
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

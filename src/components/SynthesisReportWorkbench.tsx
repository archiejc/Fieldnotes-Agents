import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  ExternalLink,
  FileText,
  Network,
  Sparkles,
  Wand2,
} from 'lucide-react';
import type {
  DataSlice,
  GeneratedArtifact,
  ProjectSource,
} from '../domain/data';
import {
  extractSliceCitationIds,
  getAvailableArtifactVersions,
  getReportVersionKey,
  parseReportOutline,
} from '../domain/reportHelpers';
import { resolveCanonicalEdgeNature } from '../domain/graphLayout';
import type { DerivedKnowledgeGraph } from '../domain/workspace';
import { useLocale } from '../domain/i18n';
import {
  AcademicProse,
  InlineAcademicText,
  extractInlineGraphRefIds,
  type GraphRefLookupItem,
} from './AcademicContent';

export interface SynthesisReportWorkbenchProps {
  projectId?: string;
  artifact: GeneratedArtifact | null;
  artifactHistory?: GeneratedArtifact[];
  graph: DerivedKnowledgeGraph;
  slices: DataSlice[];
  sources: ProjectSource[];
  compactSplit?: boolean;
  onTraceGraphItem: (itemId: string) => void;
  onInspectSlice?: (sliceId: string) => void;
  onRequestSectionRefinement?: (
    artifact: GeneratedArtifact,
    sectionIndex: number,
    sectionHeading: string,
  ) => void;
  onGenerateReport?: () => void;
}

function truncateCompactLabel(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function SynthesisReportWorkbench({
  artifact,
  artifactHistory = [],
  graph,
  slices,
  sources,
  compactSplit = false,
  onTraceGraphItem,
  onInspectSlice,
  onRequestSectionRefinement,
  onGenerateReport,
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
  const prevLatestKeyRef = useRef<string | null>(null);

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
      // Auto-advance only if user was previously viewing latest and a newer version just arrived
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

  const scrollToSection = (sectionId: string) => {
    setActiveSectionId(sectionId);
    if (typeof document !== 'undefined') {
      const el = document.getElementById(sectionId);
      if (el && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }
  };

  if (!activeArtifact) {
    return (
      <div
        data-testid="synthesis-report-empty"
        className="lg-card rounded-[8px] bg-[#FBFAF7] border border-[#D5CFC3] p-10 text-center space-y-4"
      >
        <div className="w-10 h-10 mx-auto rounded-[8px] bg-[#EBF1F5] border border-[#C5D5E0] text-[#2C5877] inline-flex items-center justify-center">
          <BookOpen className="w-5 h-5" aria-hidden="true" />
        </div>
        <div className="space-y-1.5 max-w-[46ch] mx-auto">
          <h2 className="text-[18px] font-semibold text-[#1D2530]">
            {isEn ? 'No Synthesis Report Yet' : '尚未生成综合研究报告'}
          </h2>
          <p className="text-[14px] text-[#525A66] leading-relaxed">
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
            className="lg-btn-primary h-[36px] px-4 rounded-[6px] text-[13.5px] font-medium inline-flex items-center gap-2 cursor-pointer"
          >
            <Sparkles className="w-4 h-4" aria-hidden="true" />
            <span>{isEn ? 'Generate Synthesis Report' : '生成综合研究报告'}</span>
          </button>
        )}
      </div>
    );
  }

  return (
    <div
      data-testid="synthesis-report-workbench"
      className="lg-card rounded-[8px] bg-[#FBFAF7] border border-[#D5CFC3] overflow-hidden flex flex-col lg:flex-row min-h-[560px]"
    >
      {/* Left Rail: Version Switcher + Chapter Outline */}
      <aside
        aria-label={isEn ? 'Report outline and versions' : '报告大纲与版本导航'}
        className={`${
          compactSplit
            ? 'lg:w-[196px]'
            : 'lg:w-[236px]'
        } shrink-0 bg-[#F3F1EC] border-b lg:border-b-0 lg:border-r border-[#D5CFC3] p-3.5 flex flex-col gap-4`}
      >
        {/* Version Switcher */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="lg-eyebrow">
              {isEn ? 'Versions' : '报告版本'}
            </span>
            <span className="font-mono text-[11px] text-[#525A66] tabular-nums">
              {versions.length}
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
                  className={`h-[26px] px-2.5 rounded-[4px] border font-mono text-[11.5px] font-medium cursor-pointer transition-colors ${
                    isSelected
                      ? 'bg-[#2C5877] border-[#2C5877] text-white'
                      : 'bg-[#FBFAF7] border-[#D5CFC3] text-[#3D4654] hover:bg-[#E6E2D9]'
                  }`}
                >
                  v{vNum}
                </button>
              );
            })}
          </div>
        </div>

        {/* Chapter Outline */}
        <nav
          aria-label={isEn ? 'Report sections outline' : '报告章节大纲'}
          className="space-y-1 flex-1 min-h-0 overflow-y-auto"
        >
          <span className="lg-eyebrow block mb-2">
            {isEn ? 'Outline' : '章节大纲'}
          </span>
          {outline.length === 0 ? (
            <p className="text-[12px] text-[#525A66]">
              {isEn ? 'Single-section report' : '单章节综合正文'}
            </p>
          ) : (
            <ul className="space-y-1">
              {outline.map((item, idx) => {
                const isActive = activeSectionId === item.id;
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      data-testid={`report-outline-item-${idx}`}
                      onClick={() => scrollToSection(item.id)}
                      className={`w-full text-left px-2.5 py-1.5 rounded-[4px] text-[12.5px] leading-snug transition-colors cursor-pointer ${
                        item.level === 3 ? 'pl-5' : ''
                      } ${
                        isActive
                          ? 'bg-[#EBF1F5] text-[#2C5877] font-semibold'
                          : 'text-[#3D4654] hover:bg-[#E6E2D9]/80 hover:text-[#1D2530]'
                      }`}
                    >
                      <span className="font-mono text-[11px] text-[#525A66] mr-1.5">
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

        {/* Grounding Stats */}
        <div className="pt-3 border-t border-[#D5CFC3] text-[12px] text-[#525A66] space-y-1">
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

      {/* Main Reading Sheet (16px comfortable measure 62-72ch, leading 1.72) */}
      <article
        key={activeVersionKey}
        className="flex-1 min-w-0 overflow-y-auto px-6 md:px-10 py-7 bg-[#FBFAF7]"
      >
        <div className="max-w-[68ch] mx-auto space-y-7">
          {/* Report Title Header */}
          <header className="pb-5 border-b border-[#D5CFC3] space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-[12px] font-mono text-[#525A66]">
              <span className="px-2 py-0.5 rounded-[4px] bg-[#EBF1F5] border border-[#C5D5E0] text-[#2C5877] font-semibold">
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
              <p className="text-[15px] text-[#525A66] leading-[1.6]">
                {activeArtifact.subtitle}
              </p>
            )}
          </header>

          {/* Structured Sections OR Markdown Fallback */}
          {activeArtifact.sections && activeArtifact.sections.length > 0 ? (
            <div className="space-y-8">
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
                    className="space-y-3.5 pb-6 border-b border-[#E3DED4] last:border-b-0"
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
                          className="lg-btn h-[28px] px-2.5 rounded-[4px] text-[12px] font-medium text-[#2C5877] inline-flex items-center gap-1.5 shrink-0 cursor-pointer"
                        >
                          <Wand2 className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>{isEn ? 'Refine Section' : '定向精修'}</span>
                        </button>
                      )}
                    </div>

                    {sec.takeaway && (
                      <div className="border-l-2 border-[#2C5877] bg-[#F3F1EC] px-3.5 py-2.5 rounded-r-[4px] text-[15px] font-medium text-[#1D2530] leading-[1.6]">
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
                            className="h-[26px] px-2 rounded-[4px] border border-[#D5CFC3] bg-[#F3F1EC] hover:bg-[#EBF1F5] hover:border-[#2C5877] text-[12px] text-[#1D2530] inline-flex items-center gap-1 cursor-pointer transition-colors"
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
                              className={`h-[26px] px-2 rounded-[4px] border text-[12px] inline-flex items-center gap-1 cursor-pointer transition-colors ${
                                isTension
                                  ? 'border-[#E8CEA3] bg-[#FEF6E7] text-[#B45309] hover:bg-[#FCECC8]'
                                  : 'border-[#D5CFC3] bg-[#F3F1EC] text-[#3D4654] hover:bg-[#EBF1F5]'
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
                              className="h-[26px] px-2 rounded-[4px] border border-[#C5D5E0] bg-[#EBF1F5] hover:bg-[#DCE7EF] text-[#2C5877] font-mono text-[11.5px] inline-flex items-center gap-1 cursor-pointer transition-colors"
                            >
                              <FileText className="w-3 h-3" aria-hidden="true" />
                              <span>{sid}</span>
                              <ExternalLink className="w-2.5 h-2.5 opacity-75" aria-hidden="true" />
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
    </div>
  );
}

import type { GeneratedArtifact } from './data';

export interface ReportOutlineItem {
  id: string;
  title: string;
  level: 2 | 3;
  sectionIndex?: number;
}

/**
 * Extracts clickable outline entries from `artifact.sections` and/or Markdown headings.
 */
export function parseReportOutline(
  artifact: GeneratedArtifact | null | undefined,
): ReportOutlineItem[] {
  if (!artifact) return [];

  if (artifact.sections && artifact.sections.length > 0) {
    return artifact.sections.map((sec, idx) => ({
      id: `report-section-${idx}`,
      title: sec.heading.trim() || `Section ${idx + 1}`,
      level: 2 as const,
      sectionIndex: idx,
    }));
  }

  const md = artifact.markdownContent ?? '';
  if (!md.trim()) return [];

  const items: ReportOutlineItem[] = [];
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  let hIdx = 0;
  for (const line of lines) {
    const match = line.trim().match(/^(#{2,3})\s+(.+)$/);
    if (!match) continue;
    const level = match[1]!.length === 2 ? 2 : 3;
    items.push({
      id: `report-md-heading-${hIdx}`,
      title: match[2]!.trim(),
      level,
    });
    hIdx += 1;
  }
  return items;
}

/**
 * Deduplicates and orders available report versions (`v1`, `v2`, ...) from `artifactHistory` + `latestArtifact`.
 */
export function getAvailableArtifactVersions(
  latestArtifact: GeneratedArtifact | null | undefined,
  artifactHistory: ReadonlyArray<GeneratedArtifact> = [],
): GeneratedArtifact[] {
  const byKey = new Map<string, GeneratedArtifact>();
  const push = (art: GeneratedArtifact | null | undefined) => {
    if (!art) return;
    const key = art.id || `v${art.versionNo ?? 1}-${art.kind}-${art.title}`;
    byKey.set(key, art);
  };

  for (const art of artifactHistory) push(art);
  push(latestArtifact);

  return Array.from(byKey.values()).sort((a, b) => {
    const va = a.versionNo ?? 1;
    const vb = b.versionNo ?? 1;
    if (va !== vb) return va - vb;
    return (a.createdAt ?? '').localeCompare(b.createdAt ?? '');
  });
}

/**
 * Extracts unique `[SLC-*]` / `[SL-*]` slice citation IDs referenced in report text.
 */
export function extractSliceCitationIds(text: string): string[] {
  if (!text) return [];
  const matches = text.matchAll(/\[((?:SLC|SL)-[A-Za-z0-9_-]+)\]/g);
  const seen = new Set<string>();
  for (const m of matches) {
    if (m[1]) seen.add(m[1]);
  }
  return Array.from(seen);
}

/**
 * Builds a pre-filled targeted section refinement prompt for Sidekick Dock.
 */
export function buildSectionRefinementPrompt(
  artifactTitle: string,
  sectionIndex: number,
  sectionHeading: string,
  locale: 'zh' | 'en',
): string {
  if (locale === 'en') {
    return `Refine Section ${sectionIndex + 1} ("${sectionHeading}") of "${artifactTitle}": tighten cross-paper evidence citations ([SLC-*]), clarify tensions/hypotheses, and preserve academic precision.`;
  }
  return `请定向精修研究报告《${artifactTitle}》的第 ${sectionIndex + 1} 节「${sectionHeading}」：强化跨文献 [SLC-*] 原文引用溯源、厘清张力与假设边界，保持学术严谨表达。`;
}

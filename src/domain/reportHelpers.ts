import type { GeneratedArtifact } from './data';

export interface ReportOutlineItem {
  id: string;
  title: string;
  level: 2 | 3;
  sectionIndex?: number;
}

/**
 * Strips duplicate leading Chinese/Arabic section numbers (e.g. `一、`, `1.`, `01 · `)
 * so chapter badges (`01`, `02`, ...) never collide with `01 一、`.
 */
export function stripLeadingSectionNumber(heading: string): string {
  const trimmed = heading.trim();
  const stripped = trimmed
    .replace(/^(?:0?\d+\s*[.、．·]\s*)+/, '')
    .replace(/^(?:[一二三四五六七八九十百]+[、.．·]\s*)+/, '')
    .trim();
  return stripped || trimmed;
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
      title: stripLeadingSectionNumber(sec.heading) || `Section ${idx + 1}`,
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
      title: stripLeadingSectionNumber(match[2]!.trim()),
      level,
    });
    hIdx += 1;
  }
  return items;
}

function pickPreferredArtifact(
  existing: GeneratedArtifact | undefined,
  candidate: GeneratedArtifact,
): GeneratedArtifact {
  if (!existing) return candidate;
  const existingHasId = Boolean(existing.id && existing.id.trim().length > 0);
  const candidateHasId = Boolean(candidate.id && candidate.id.trim().length > 0);
  if (candidateHasId && !existingHasId) return candidate;
  if (existingHasId && !candidateHasId) return existing;

  const existingCreated = existing.createdAt ?? '';
  const candidateCreated = candidate.createdAt ?? '';
  if (candidateCreated && existingCreated && candidateCreated !== existingCreated) {
    return candidateCreated > existingCreated ? candidate : existing;
  }

  const score = (art: GeneratedArtifact) =>
    (art.sections?.length ?? 0) * 10 +
    (art.markdownContent && art.markdownContent.trim().length > 0 ? 1 : 0);
  const sCand = score(candidate);
  const sExist = score(existing);
  if (sCand !== sExist) return sCand > sExist ? candidate : existing;

  return candidate;
}

export function getReportVersionKey(art: GeneratedArtifact, fallbackIdx = 0): string {
  const cleanId = art.id?.trim();
  if (cleanId) return cleanId;
  return `${art.kind}::v${art.versionNo ?? fallbackIdx + 1}`;
}

/**
 * Deduplicates and orders available report versions (`v1`, `v2`, ...) from `artifactHistory` + `latestArtifact`.
 * Deduplicates by both `id` and `(kind, versionNo)`, preferring persisted DB artifacts over ephemeral stubs.
 */
export function getAvailableArtifactVersions(
  latestArtifact: GeneratedArtifact | null | undefined,
  artifactHistory: ReadonlyArray<GeneratedArtifact> = [],
): GeneratedArtifact[] {
  const bySemanticVersion = new Map<string, GeneratedArtifact>();
  const idToSemanticKey = new Map<string, string>();

  const push = (art: GeneratedArtifact | null | undefined) => {
    if (!art) return;
    const cleanId = art.id?.trim();
    const semanticKey = `${art.kind}::v${art.versionNo ?? 1}`;
    const targetKey = (cleanId && idToSemanticKey.get(cleanId)) || semanticKey;

    const chosen = pickPreferredArtifact(bySemanticVersion.get(targetKey), art);
    bySemanticVersion.set(targetKey, chosen);
    if (cleanId) {
      idToSemanticKey.set(cleanId, targetKey);
    }
    if (chosen.id?.trim()) {
      idToSemanticKey.set(chosen.id.trim(), targetKey);
    }
  };

  for (const art of artifactHistory) push(art);
  push(latestArtifact);

  return Array.from(bySemanticVersion.values()).sort((a, b) => {
    const va = a.versionNo ?? 1;
    const vb = b.versionNo ?? 1;
    if (va !== vb) return va - vb;
    return (a.createdAt ?? '').localeCompare(b.createdAt ?? '');
  });
}

/** A null selection follows the latest version as new reports arrive. */
export function resolveReportSelection(
  artifact: GeneratedArtifact | null | undefined,
  history: ReadonlyArray<GeneratedArtifact> | undefined,
  selectedKey: string | null,
) {
  const versions = getAvailableArtifactVersions(artifact, history);
  // Version numbers restart for each kind, e.g. design v1 can follow framework v2.
  const persistedIndex = artifact?.id ? versions.findIndex((v) => v.id === artifact.id) : -1;
  const latestIndex = persistedIndex === -1 ? versions.length - 1 : persistedIndex;
  const selectedIndex = selectedKey
    ? versions.findIndex((version, index) => getReportVersionKey(version, index) === selectedKey)
    : -1;
  const index = selectedIndex === -1 ? latestIndex : selectedIndex;
  const activeArtifact = versions[index] ?? null;
  return {
    versions,
    latestIndex,
    activeArtifact,
    activeVersionKey: activeArtifact ? getReportVersionKey(activeArtifact, index) : 'none',
    versionNo: activeArtifact?.versionNo ?? index + 1,
  };
}

export function reportMarkdownFilename(title: string, versionNo: number): string {
  const slug = title.toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .slice(0, 64)
    .replace(/^-+|-+$/g, '');
  return `${slug || 'fieldnotes-report'}-v${versionNo}.md`;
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

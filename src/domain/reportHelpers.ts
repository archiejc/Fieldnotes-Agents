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

export interface ExcerptCitationMention {
  raw: string;
  kind: 'code' | 'en_alias' | 'zh_alias';
  normalizedToken: string;
  aliasSuffix: string | null;
  numericIndex: number | null;
}

export interface ExcerptCitationResolution {
  validSliceIds: string[];
  danglingRefs: string[];
  malformedRefs: string[];
  mentions: ExcerptCitationMention[];
}

const CANONICAL_SLICE_ID_RE = /^(?:[A-Za-z0-9]{1,16}-)?SLC-\d{1,6}$/;
const MALFORMED_SL_BRACKET_GROUP_RE = /\[([^\]]*)\]/g;
const CODE_TOKEN_RE =
  /(?<![A-Za-z0-9_-])((?:[A-Za-z0-9]{1,16}-)?(?:SLC|SL)-[A-Za-z0-9_-]*)(?![A-Za-z0-9_-])/gi;
const EN_EXCERPT_ALIAS_RE =
  /(?<![A-Za-z0-9_-])[Ee]xcerpts?\s*#?\s*(\d+[A-Za-z0-9_-]*|[A-Z]{2,}(?:-[A-Z0-9]+)*)(?![A-Za-z0-9_-])/g;
const ZH_EXCERPT_ALIAS_RE =
  /摘录\s*#?\s*(\d+[A-Za-z0-9_-]*|[A-Z]{2,}(?:-[A-Z0-9]+)*)(?![A-Za-z0-9_-])/g;

export function parseExcerptCitationMentions(text: string): ExcerptCitationMention[] {
  if (!text) return [];
  const mentions: ExcerptCitationMention[] = [];
  const seenSpan = new Set<string>();

  const pushMention = (start: number, mention: ExcerptCitationMention) => {
    const key = `${start}:${mention.raw}`;
    if (seenSpan.has(key)) return;
    seenSpan.add(key);
    mentions.push(mention);
  };

  // 1. Bare, CJK-adjacent, or bracketed SLC-* / SL-* tokens
  CODE_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CODE_TOKEN_RE.exec(text)) !== null) {
    const raw = m[1] ?? '';
    if (!raw) continue;
    pushMention(m.index, {
      raw,
      kind: 'code',
      normalizedToken: raw.toUpperCase(),
      aliasSuffix: null,
      numericIndex: null,
    });
  }

  // Also check comma-separated or hyphenless SL999/SLC999 inside [brackets]
  MALFORMED_SL_BRACKET_GROUP_RE.lastIndex = 0;
  while ((m = MALFORMED_SL_BRACKET_GROUP_RE.exec(text)) !== null) {
    const inner = m[1] ?? '';
    const parts = inner.split(/[\s,;]+/).filter(Boolean);
    for (const part of parts) {
      if (/^(?:[A-Za-z0-9]{1,16}-)?SLC?\d+[A-Za-z0-9_-]*$/i.test(part)) {
        pushMention(m.index, {
          raw: part,
          kind: 'code',
          normalizedToken: part.toUpperCase(),
          aliasSuffix: null,
          numericIndex: null,
        });
      }
    }
  }

  // 2. English natural-language alias ("Excerpt 99", "Excerpt #12", "Excerpt XYZ")
  EN_EXCERPT_ALIAS_RE.lastIndex = 0;
  while ((m = EN_EXCERPT_ALIAS_RE.exec(text)) !== null) {
    const suffix = (m[1] ?? '').trim();
    const numeric = /^\d+$/.test(suffix) ? Number.parseInt(suffix, 10) : null;
    pushMention(m.index, {
      raw: m[0],
      kind: 'en_alias',
      normalizedToken: suffix.toUpperCase(),
      aliasSuffix: suffix,
      numericIndex: numeric,
    });
  }

  // 3. Chinese natural-language alias ("摘录99", "摘录 12", "摘录 #5")
  ZH_EXCERPT_ALIAS_RE.lastIndex = 0;
  while ((m = ZH_EXCERPT_ALIAS_RE.exec(text)) !== null) {
    const suffix = (m[1] ?? '').trim();
    const numeric = /^\d+$/.test(suffix) ? Number.parseInt(suffix, 10) : null;
    pushMention(m.index, {
      raw: m[0],
      kind: 'zh_alias',
      normalizedToken: suffix.toUpperCase(),
      aliasSuffix: suffix,
      numericIndex: numeric,
    });
  }

  return mentions;
}

export function resolveExcerptCitations(
  text: string,
  context: {
    validSliceIds?: ReadonlySet<string>;
    orderedSlices?: ReadonlyArray<{ id: string }>;
  } = {},
): ExcerptCitationResolution {
  const mentions = parseExcerptCitationMentions(text);
  const validOut = new Set<string>();
  const danglingOut = new Set<string>();
  const malformedOut = new Set<string>();

  const validLookup = new Map<string, string>();
  if (context.validSliceIds) {
    for (const sid of context.validSliceIds) {
      validLookup.set(sid.trim().toUpperCase(), sid.trim());
    }
  }

  const resolveNumericAliasToSlice = (num: number): { id: string | null; valid: boolean } => {
    if (!Number.isFinite(num) || num < 1) {
      return { id: null, valid: false };
    }
    if (context.orderedSlices) {
      if (num > context.orderedSlices.length) {
        return { id: null, valid: false };
      }
      const target = context.orderedSlices[num - 1]!;
      const exactValid = context.validSliceIds
        ? validLookup.get(target.id.toUpperCase()) ?? null
        : target.id;
      return { id: exactValid, valid: Boolean(exactValid) };
    }
    if (context.validSliceIds) {
      const padded2 = String(num).padStart(2, '0');
      const directCandidates = [
        `SLC-${padded2}`,
        `SLC-${num}`,
      ];
      for (const cand of directCandidates) {
        const hit = validLookup.get(cand);
        if (hit) return { id: hit, valid: true };
      }
    }
    return { id: null, valid: false };
  };

  for (const mention of mentions) {
    if (mention.kind === 'code') {
      const matched = context.validSliceIds ? validLookup.get(mention.normalizedToken) : undefined;
      if (matched) {
        validOut.add(matched);
      } else {
        danglingOut.add(mention.raw);
        if (!CANONICAL_SLICE_ID_RE.test(mention.normalizedToken)) {
          malformedOut.add(mention.raw);
        }
      }
      continue;
    }

    if (mention.numericIndex !== null) {
      const resolved = resolveNumericAliasToSlice(mention.numericIndex);
      if (resolved.valid && resolved.id) {
        validOut.add(resolved.id);
      } else {
        danglingOut.add(mention.raw);
      }
    } else {
      const suffixToken = `SLC-${mention.normalizedToken}`;
      const matched = context.validSliceIds ? validLookup.get(suffixToken) : undefined;
      if (matched) {
        validOut.add(matched);
      } else {
        danglingOut.add(mention.raw);
        malformedOut.add(mention.raw);
      }
    }
  }

  return {
    validSliceIds: Array.from(validOut),
    danglingRefs: Array.from(danglingOut),
    malformedRefs: Array.from(malformedOut),
    mentions,
  };
}

/**
 * Extracts unique canonical `[SLC-*]` / `[SL-*]` slice citation IDs referenced in report text.
 */
export function extractSliceCitationIds(text: string): string[] {
  if (!text) return [];
  const matches = text.matchAll(/\[((?:[A-Za-z0-9]{1,16}-)?SLC-[A-Za-z0-9_-]+|SL-\d+)\]/g);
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

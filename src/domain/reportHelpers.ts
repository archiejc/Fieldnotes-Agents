import type { GeneratedArtifact } from './data';

export interface ReportOutlineItem {
  id: string;
  title: string;
  level: 2 | 3;
  sectionIndex?: number;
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

export function stripLeadingSectionNumber(heading: string): string {
  const trimmed = heading.trim();
  return (
    trimmed
      .replace(/^(?:0?\d+\s*[.、．·]\s*)+/, '')
      .replace(/^(?:[一二三四五六七八九十百]+[、.．·]\s*)+/, '')
      .trim() || trimmed
  );
}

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
  for (const line of md.replace(/\r\n/g, '\n').split('\n')) {
    const match = line.trim().match(/^(#{2,3})\s+(.+)$/);
    if (!match) continue;
    items.push({
      id: `report-md-heading-${items.length}`,
      title: stripLeadingSectionNumber(match[2]!.trim()),
      level: match[1]!.length === 2 ? 2 : 3,
    });
  }
  return items;
}

function pickPreferredArtifact(
  existing: GeneratedArtifact | undefined,
  candidate: GeneratedArtifact,
): GeneratedArtifact {
  if (!existing) return candidate;
  const eHas = Boolean(existing.id?.trim());
  const cHas = Boolean(candidate.id?.trim());
  if (cHas !== eHas) return cHas ? candidate : existing;
  const eAt = existing.createdAt ?? '';
  const cAt = candidate.createdAt ?? '';
  if (cAt && eAt && cAt !== eAt) return cAt > eAt ? candidate : existing;
  const score = (art: GeneratedArtifact) =>
    (art.sections?.length ?? 0) * 10 + (art.markdownContent?.trim() ? 1 : 0);
  const diff = score(candidate) - score(existing);
  return diff >= 0 ? candidate : existing;
}

export function getReportVersionKey(art: GeneratedArtifact, fallbackIdx = 0): string {
  return art.id?.trim() || `${art.kind}::v${art.versionNo ?? fallbackIdx + 1}`;
}

export function getAvailableArtifactVersions(
  latestArtifact: GeneratedArtifact | null | undefined,
  artifactHistory: ReadonlyArray<GeneratedArtifact> = [],
): GeneratedArtifact[] {
  const bySemantic = new Map<string, GeneratedArtifact>();
  const idToKey = new Map<string, string>();
  const push = (art: GeneratedArtifact | null | undefined) => {
    if (!art) return;
    const cleanId = art.id?.trim();
    const targetKey = (cleanId && idToKey.get(cleanId)) || `${art.kind}::v${art.versionNo ?? 1}`;
    const chosen = pickPreferredArtifact(bySemantic.get(targetKey), art);
    bySemantic.set(targetKey, chosen);
    if (cleanId) idToKey.set(cleanId, targetKey);
    if (chosen.id?.trim()) idToKey.set(chosen.id.trim(), targetKey);
  };
  artifactHistory.forEach(push);
  push(latestArtifact);
  return Array.from(bySemantic.values()).sort(
    (a, b) => (a.versionNo ?? 1) - (b.versionNo ?? 1) || (a.createdAt ?? '').localeCompare(b.createdAt ?? ''),
  );
}

export function resolveReportSelection(
  artifact: GeneratedArtifact | null | undefined,
  history: ReadonlyArray<GeneratedArtifact> | undefined,
  selectedKey: string | null,
) {
  const versions = getAvailableArtifactVersions(artifact, history);
  const persistedIndex = artifact?.id ? versions.findIndex((v) => v.id === artifact.id) : -1;
  const latestIndex = persistedIndex === -1 ? versions.length - 1 : persistedIndex;
  const selectedIndex = selectedKey
    ? versions.findIndex((v, i) => getReportVersionKey(v, i) === selectedKey)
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
  const slug = title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 64).replace(/^-+|-+$/g, '');
  return `${slug || 'fieldnotes-report'}-v${versionNo}.md`;
}

const CANONICAL_SLICE_ID_RE = /^(?:[A-Za-z0-9]{1,16}-)?SLC-(?:[A-Za-z0-9_]{1,16}-)?\d{1,6}$/;
const MALFORMED_SL_BRACKET_GROUP_RE = /\[([^\]]*)\]/g;
const CODE_TOKEN_RE =
  /(?<![A-Za-z0-9_-])((?:[A-Za-z0-9]{1,16}-)?(?:SLC|SL)-[A-Za-z0-9_-]*)(?![A-Za-z0-9_-])/gi;
const EN_EXCERPT_ALIAS_RE =
  /(?<![A-Za-z0-9_-])[Ee]xcerpts?\s*(#?\d+(?:[A-Za-z0-9_-]*)(?:\s*(?:,\s*(?:and|&|or)?|\s+(?:and|or)\s+|&|[-–—~]|\s+to\s+)\s*#?\d+(?:[A-Za-z0-9_-]*))*|[A-Z]{2,}(?:-[A-Z0-9]+)*)(?![A-Za-z0-9_-])/g;
const ZH_ORDINAL_EXCERPT_RE =
  /第\s*(#?(?:[\d一二两三四五六七八九十]+(?:[A-Za-z0-9_-]*))(?:\s*(?:、|，|,|和|与|及|或|[-–—~至到])\s*#?(?:[\d一二两三四五六七八九十]+(?:[A-Za-z0-9_-]*)))*)\s*条(?:研究|核心|证据)?摘录(?![A-Za-z0-9_-])/g;
const ZH_EXCERPT_ALIAS_RE =
  /摘录\s*(?:(第)\s*(#?(?:[\d一二两三四五六七八九十]+(?:[A-Za-z0-9_-]*))(?:\s*(?:、|，|,|和|与|及|或|[-–—~至到])\s*(?:第\s*)?#?(?:[\d一二两三四五六七八九十]+(?:[A-Za-z0-9_-]*)))*)\s*条?|(#?\d+(?:[A-Za-z0-9_-]*)(?:\s*(?:、|，|,|和|与|及|或|[-–—~至到])\s*(?:第\s*)?#?\d+(?:[A-Za-z0-9_-]*))*\s*条?|[A-Z]{2,}(?:-[A-Z0-9]+)*))(?![A-Za-z0-9_-])/g;

const CJK_DIGIT_MAP: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function parseChineseOrArabicOrdinal(rawToken: string): number | null {
  const token = rawToken.trim().replace(/^#/, '');
  if (!token) return null;
  if (/^\d+$/.test(token)) {
    const n = Number.parseInt(token, 10);
    return Number.isSafeInteger(n) && n >= 1 ? n : null;
  }
  if (token === '十') return 10;
  if (CJK_DIGIT_MAP[token] !== undefined) return CJK_DIGIT_MAP[token]!;
  if (token.startsWith('十') && token.length === 2 && CJK_DIGIT_MAP[token[1]!]) return 10 + CJK_DIGIT_MAP[token[1]!]!;
  if (token.endsWith('十') && token.length === 2 && CJK_DIGIT_MAP[token[0]!]) return CJK_DIGIT_MAP[token[0]!]! * 10;
  if (token.length === 3 && token[1] === '十' && CJK_DIGIT_MAP[token[0]!] && CJK_DIGIT_MAP[token[2]!]) {
    return CJK_DIGIT_MAP[token[0]!]! * 10 + CJK_DIGIT_MAP[token[2]!]!;
  }
  return null;
}

function expandOrdinalOrAliasList(expr: string): Array<{ suffix: string; numericIndex: number | null }> {
  const trimmed = expr.trim().replace(/条$/, '').trim();
  if (!trimmed) return [];
  if (/^[A-Z]{2,}(?:-[A-Z0-9]+)*$/.test(trimmed)) return [{ suffix: trimmed, numericIndex: null }];
  const out: Array<{ suffix: string; numericIndex: number | null }> = [];
  const parts = trimmed
    .split(/(?:,\s*(?:and|&|or)?\b|\s+(?:and|or)\b|[、，,&和与及或])/i)
    .map((p) => p.replace(/^第\s*/, '').trim())
    .filter(Boolean);

  for (const part of parts) {
    const rm = /^#?([\d一二两三四五六七八九十]+)\s*(?:[-–—~至到]|\bto\b)\s*(?:第\s*)?#?([\d一二两三四五六七八九十]+)$/i.exec(part);
    if (rm) {
      const a = parseChineseOrArabicOrdinal(rm[1]!);
      const b = parseChineseOrArabicOrdinal(rm[2]!);
      if (a !== null && b !== null) {
        if (b >= a && b - a <= 32) {
          for (let n = a; n <= b; n += 1) out.push({ suffix: String(n), numericIndex: n });
        } else {
          out.push({ suffix: String(a), numericIndex: a });
          if (b !== a) out.push({ suffix: String(b), numericIndex: b });
        }
        continue;
      }
    }
    const n = parseChineseOrArabicOrdinal(part);
    if (n !== null) out.push({ suffix: String(n), numericIndex: n });
    else {
      const clean = part.replace(/^#/, '').trim();
      if (clean) out.push({ suffix: clean, numericIndex: null });
    }
  }
  return out;
}

export function parseExcerptCitationMentions(text: string): ExcerptCitationMention[] {
  if (!text) return [];
  const mentions: ExcerptCitationMention[] = [];
  const seen = new Set<string>();
  const push = (start: number, mention: ExcerptCitationMention) => {
    const key = `${start}:${mention.raw}`;
    if (!seen.has(key)) {
      seen.add(key);
      mentions.push(mention);
    }
  };

  const scan = (
    re: RegExp,
    onMatch: (m: RegExpExecArray) => void,
  ) => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) onMatch(m);
  };

  scan(CODE_TOKEN_RE, (m) => {
    const raw = m[1] ?? '';
    if (raw) push(m.index, { raw, kind: 'code', normalizedToken: raw.toUpperCase(), aliasSuffix: null, numericIndex: null });
  });
  scan(MALFORMED_SL_BRACKET_GROUP_RE, (m) => {
    for (const part of (m[1] ?? '').split(/[\s,;]+/).filter(Boolean)) {
      if (/^(?:[A-Za-z0-9]{1,16}-)?SLC?\d+[A-Za-z0-9_-]*$/i.test(part)) {
        push(m.index, { raw: part, kind: 'code', normalizedToken: part.toUpperCase(), aliasSuffix: null, numericIndex: null });
      }
    }
  });
  const pushAliases = (
    m: RegExpExecArray,
    expr: string,
    kind: 'en_alias' | 'zh_alias',
    formatSingle: (suffix: string) => string,
  ) => {
    const items = expandOrdinalOrAliasList(expr.trim());
    for (const item of items) {
      push(m.index, {
        raw: items.length === 1 ? m[0] : formatSingle(item.suffix),
        kind,
        normalizedToken: item.suffix.toUpperCase(),
        aliasSuffix: item.suffix,
        numericIndex: item.numericIndex,
      });
    }
  };

  scan(EN_EXCERPT_ALIAS_RE, (m) => pushAliases(m, m[1] ?? '', 'en_alias', (s) => `Excerpt ${s}`));
  scan(ZH_ORDINAL_EXCERPT_RE, (m) => pushAliases(m, m[1] ?? '', 'zh_alias', (s) => `第${s}条摘录`));
  scan(ZH_EXCERPT_ALIAS_RE, (m) =>
    pushAliases(m, m[2] ?? m[3] ?? '', 'zh_alias', (s) => (m[1] ? `摘录第${s}条` : `摘录 ${s}`)),
  );

  return mentions;
}

export function resolveExcerptCitations(
  text: string,
  context: { validSliceIds?: ReadonlySet<string>; orderedSlices?: ReadonlyArray<{ id: string }> } = {},
): ExcerptCitationResolution {
  const mentions = parseExcerptCitationMentions(text);
  const validOut = new Set<string>();
  const danglingOut = new Set<string>();
  const malformedOut = new Set<string>();
  const validLookup = new Map<string, string>();
  if (context.validSliceIds) {
    for (const sid of context.validSliceIds) validLookup.set(sid.trim().toUpperCase(), sid.trim());
  }

  const resolveNum = (num: number): string | null => {
    if (!Number.isFinite(num) || num < 1) return null;
    if (context.orderedSlices) {
      const target = context.orderedSlices[num - 1];
      if (!target) return null;
      return context.validSliceIds ? validLookup.get(target.id.toUpperCase()) ?? null : target.id;
    }
    if (context.validSliceIds) {
      const pad = String(num).padStart(2, '0');
      return validLookup.get(`SLC-${pad}`) ?? validLookup.get(`SLC-${num}`) ?? null;
    }
    return null;
  };

  for (const mention of mentions) {
    if (mention.kind === 'code') {
      const hit = context.validSliceIds ? validLookup.get(mention.normalizedToken) : undefined;
      if (hit) validOut.add(hit);
      else {
        danglingOut.add(mention.raw);
        if (!CANONICAL_SLICE_ID_RE.test(mention.normalizedToken)) malformedOut.add(mention.raw);
      }
    } else if (mention.numericIndex !== null) {
      const hit = resolveNum(mention.numericIndex);
      if (hit) validOut.add(hit);
      else danglingOut.add(mention.raw);
    } else {
      const hit = context.validSliceIds ? validLookup.get(`SLC-${mention.normalizedToken}`) : undefined;
      if (hit) validOut.add(hit);
      else {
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

export function extractSliceCitationIds(
  text: string,
  context?: { validSliceIds?: ReadonlySet<string>; orderedSlices?: ReadonlyArray<{ id: string }> },
): string[] {
  if (!text) return [];
  if (context?.validSliceIds || context?.orderedSlices) {
    return resolveExcerptCitations(text, context).validSliceIds;
  }
  const seen = new Set<string>();
  for (const mention of parseExcerptCitationMentions(text)) {
    if (mention.kind === 'code') {
      if (/^(?:(?:[A-Za-z0-9]{1,16}-)?SLC-(?:[A-Za-z0-9_]{1,16}-)?\d{1,6}|SL-(?:[A-Za-z0-9_]{1,16}-)?\d{1,6})$/i.test(mention.raw)) {
        seen.add(mention.raw);
      }
    } else if (mention.numericIndex !== null && mention.numericIndex >= 1) {
      seen.add(`SLC-${String(mention.numericIndex).padStart(2, '0')}`);
    }
  }
  return Array.from(seen);
}

export function buildSectionRefinementPrompt(
  artifactTitle: string,
  sectionIndex: number,
  sectionHeading: string,
  locale: 'zh' | 'en',
): string {
  return locale === 'en'
    ? `Refine Section ${sectionIndex + 1} ("${sectionHeading}") of "${artifactTitle}": tighten cross-paper evidence citations ([SLC-*]), clarify tensions/hypotheses, and preserve academic precision.`
    : `请定向精修研究报告《${artifactTitle}》的第 ${sectionIndex + 1} 节「${sectionHeading}」：强化跨文献 [SLC-*] 原文引用溯源、厘清张力与假设边界，保持学术严谨表达。`;
}

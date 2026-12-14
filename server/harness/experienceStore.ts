import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StageId, StudioState } from '../../src/domain/apiTypes';

export const POSITIVE_ATTRIBUTION_KINDS = [
  'clean_win',
  'positive_contrast',
  'verified_gain',
] as const;

export type PositiveAttributionKind = (typeof POSITIVE_ATTRIBUTION_KINDS)[number];

export interface DomainExperienceEntry {
  id: string;
  domainSlug: string;
  cue: string;
  lesson: string;
  evidence: string;
  attribution: string;
  relatedSkills?: string[];
}

export interface ExperienceIndexRecord {
  domainSlug: string;
  title: string;
  cues: string[];
  relatedSkills: string[];
  cardChars: number;
}

export interface ExperienceStoreSummary {
  experiencesDir: string;
  fingerprint: string;
  recordedFingerprint: string | null;
  alwaysOnIndexChars: number;
  domains: ExperienceIndexRecord[];
  entriesByDomain: Record<string, DomainExperienceEntry[]>;
}

export interface ExperienceValidationResult {
  ok: boolean;
  errors: string[];
}

export interface ExperienceStoreValidationResult extends ExperienceValidationResult {
  fingerprint: string;
  recordedFingerprint: string | null;
  summary: ExperienceStoreSummary;
}

export interface RetrievedExperienceContext {
  isColdStart: boolean;
  matchedDomains: string[];
  entries: DomainExperienceEntry[];
  injectedPromptBlock: string;
  fingerprint: string;
}

const DEFAULT_EXPERIENCES_DIR = path.resolve(
  fileURLToPath(new URL('../../.agents/experiences', import.meta.url)),
);

const REJECTED_ATTRIBUTION_TOKENS = new Set([
  'confounded',
  'no_entry',
  'negative',
  'regression',
  'tie',
  'degraded',
  'unverified',
  'failed',
  'unsafe',
  'keep_base',
  'unknown',
  'none',
  'null',
  'empty',
]);

const STUB_VALUES = new Set([
  'todo',
  'tbd',
  'n/a',
  'na',
  'none',
  'null',
  'placeholder',
  'pending',
  '待补充',
  '待填写',
  '暂无',
]);

const BANNED_META_VOCAB_RE = new RegExp(
  `\\b(?:${['bench' + 'mark', 'eval' + 'uation', 'gra' + 'der', 'rub' + 'ric', 'sco' + 're'].join('|')})\\b`,
  'i',
);

const GRADER_MARKER_FRAGMENTS = [
  ['deterministic', 'eval', 'summary'].join('_'),
  ['deterministic', 'eval', 'result'].join('_'),
  ['judge', 'scope', 'and', 'deterministic', 'status'].join('_'),
  ['Judge findings on', 'the rendered result'].join(' '),
  '"' + ['passed', 'count'].join('_') + '"',
  '"' + ['pass', 'rate'].join('_') + '"',
  '"' + ['test', 'pass', 'rate'].join('_') + '"',
  ['RUBRICS', 'json'].join('.'),
  ['--', 'dangerously', 'bypass', 'approvals', 'and', 'sandbox'].join('-'),
];

const PRIVATE_ID_LEAK_RE =
  /\b(?:PROJ|SRC|SLC|ANC|MSG|ART|REL|TR)-[A-Za-z0-9_-]{2,}\b|\bnode-[a-z0-9]{4,}-[a-z0-9-]+\b/i;

const UNVERIFIED_OR_PRIVATE_CONTENT_RE =
  /\b(?:unverified\s+claim|unconfirmed\s+rumor|private\s+project\s+verbatim|raw\s+private\s+quote)\b|未经核实|未核实结论|私密原文/i;

const SECRET_LEAK_RE =
  /AIzaSy[A-Za-z0-9_-]{33}|sk-ant-api03-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{40,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|-----BEGIN (?:RSA |EC |OPENSSH |PRIVATE )?PRIVATE KEY-----/;

const summaryCache = new Map<string, { fingerprint: string; summary: ExperienceStoreSummary }>();

function normalizeEol(raw: string): string {
  return raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

function splitCues(rawCue: string): string[] {
  return rawCue
    .split(/[,，|;/]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
}

export function clearExperienceSummaryCache(experiencesDir?: string): void {
  if (experiencesDir) {
    summaryCache.delete(path.resolve(experiencesDir));
    return;
  }
  summaryCache.clear();
}

export function validateExperienceEntry(
  entry: Partial<DomainExperienceEntry> & {
    cue?: unknown;
    lesson?: unknown;
    evidence?: unknown;
    attribution?: unknown;
  },
): ExperienceValidationResult {
  const errors: string[] = [];

  const cue = typeof entry.cue === 'string' ? entry.cue.trim() : '';
  const lesson = typeof entry.lesson === 'string' ? entry.lesson.trim() : '';
  const evidence = typeof entry.evidence === 'string' ? entry.evidence.trim() : '';
  const attribution =
    typeof entry.attribution === 'string' ? entry.attribution.trim() : '';

  if (!cue || cue.length < 4 || STUB_VALUES.has(cue.toLowerCase())) {
    errors.push('Experience entry requires a concrete, non-empty "cue" field (>= 4 chars).');
  }
  if (!lesson || lesson.length < 4 || STUB_VALUES.has(lesson.toLowerCase())) {
    errors.push('Experience entry requires a concrete, non-empty "lesson" field (>= 4 chars).');
  }
  if (!evidence || evidence.length < 4 || STUB_VALUES.has(evidence.toLowerCase())) {
    errors.push('Experience entry requires a concrete, non-empty "evidence" field (>= 4 chars).');
  }

  const normalizedAttr = attribution.toLowerCase();
  if (!attribution) {
    errors.push('Experience entry requires an explicit positive "attribution" field.');
  } else if (
    REJECTED_ATTRIBUTION_TOKENS.has(normalizedAttr) ||
    !(POSITIVE_ATTRIBUTION_KINDS as ReadonlyArray<string>).includes(attribution)
  ) {
    errors.push(
      `Experience attribution "${attribution}" rejected: only clean positive attributions (${POSITIVE_ATTRIBUTION_KINDS.join(', ')}) are permitted; confounded, NO_ENTRY, and negative/unverified entries are blocked.`,
    );
  }

  const combinedFields = [
    entry.id ?? '',
    entry.domainSlug ?? '',
    cue,
    lesson,
    evidence,
  ].join('\n');

  if (/\bconfounded\b|\bno_entry\b|混杂归因|无干净对照/i.test(combinedFields)) {
    errors.push(
      'Experience content rejected: confounded or NO_ENTRY attribution markers must never enter EXPERIENCE.md.',
    );
  }

  if (PRIVATE_ID_LEAK_RE.test(combinedFields)) {
    errors.push(
      'Experience content rejected: concrete project record IDs (SRC-/SLC-/PROJ-/MSG-/ART-/REL-/node-) must not be stored in shared domain experiences.',
    );
  }

  if (UNVERIFIED_OR_PRIVATE_CONTENT_RE.test(combinedFields)) {
    errors.push(
      'Experience content rejected: private verbatim excerpts or unverified claims are prohibited.',
    );
  }

  if (/"[^"\n]{140,}"|\u201c[^\u201d\n]{140,}\u201d|^\s*>/m.test(lesson + '\n' + evidence)) {
    errors.push(
      'Experience content rejected: long verbatim raw quotes (>140 chars) or blockquote excerpts are prohibited.',
    );
  }

  if (BANNED_META_VOCAB_RE.test(combinedFields)) {
    errors.push(
      'Experience content rejected: contains prohibited meta-prompt or leakage terminology.',
    );
  }

  for (const marker of GRADER_MARKER_FRAGMENTS) {
    if (combinedFields.includes(marker)) {
      errors.push(`Experience content rejected: prohibited marker "${marker}" detected.`);
    }
  }

  if (SECRET_LEAK_RE.test(combinedFields)) {
    errors.push('Experience content rejected: credential or API key pattern detected.');
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

function parseExperienceMarkdownFile(
  filePath: string,
  fallbackSlug: string,
): {
  domainSlug: string;
  title: string;
  relatedSkills: string[];
  cues: string[];
  entries: DomainExperienceEntry[];
} {
  const raw = normalizeEol(fs.readFileSync(filePath, 'utf8'));
  let domainSlug = fallbackSlug;
  let title = fallbackSlug;
  const relatedSkills: string[] = [];
  const topCues: string[] = [];
  let body = raw;

  const fmMatch = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/.exec(raw);
  if (fmMatch) {
    const fmLines = fmMatch[1]!.split('\n');
    body = fmMatch[2] ?? '';
    let activeList: 'relatedSkills' | 'cues' | null = null;
    for (const line of fmLines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (/^\s+-\s+/.test(line) && activeList) {
        const val = trimmed.replace(/^-\s+/, '').replace(/^["']|["']$/g, '').trim();
        if (val) {
          if (activeList === 'relatedSkills') relatedSkills.push(val);
          else topCues.push(val);
        }
        continue;
      }
      activeList = null;
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
      if (!kv) continue;
      const [, key, valRaw] = kv;
      const val = (valRaw ?? '').trim().replace(/^["']|["']$/g, '');
      if (key === 'domain' && val) domainSlug = val;
      else if (key === 'title' && val) title = val;
      else if (key === 'relatedSkills' && !val) activeList = 'relatedSkills';
      else if (key === 'cues' && !val) activeList = 'cues';
    }
  }

  const entries: DomainExperienceEntry[] = [];
  const cardBlocks = body.split(/^##\s+Card:\s*/m).slice(1);
  for (const block of cardBlocks) {
    const lines = block.split('\n');
    const cardId = (lines[0] ?? '').trim();
    if (!cardId) continue;

    let cue = '';
    let attribution = '';
    let lesson = '';
    let evidence = '';
    let cardSkills: string[] | undefined;

    for (const line of lines.slice(1)) {
      const fieldMatch = /^\s*-\s*\*\*([a-zA-Z0-9_-]+)\*\*\s*:\s*(.*)$/.exec(line);
      if (!fieldMatch) continue;
      const fieldKey = fieldMatch[1]!.toLowerCase();
      const fieldVal = fieldMatch[2]!.trim();
      if (fieldKey === 'cue') cue = fieldVal;
      else if (fieldKey === 'attribution') attribution = fieldVal;
      else if (fieldKey === 'lesson') lesson = fieldVal;
      else if (fieldKey === 'evidence') evidence = fieldVal;
      else if (fieldKey === 'skills') {
        cardSkills = fieldVal
          .split(/[,，]+/)
          .map((s) => s.trim())
          .filter(Boolean);
      }
    }

    entries.push({
      id: cardId,
      domainSlug,
      cue,
      lesson,
      evidence,
      attribution,
      relatedSkills: cardSkills ?? relatedSkills,
    });
  }

  return {
    domainSlug,
    title,
    relatedSkills,
    cues: topCues.length > 0 ? topCues : entries.flatMap((e) => splitCues(e.cue)),
    entries,
  };
}

function parseIndexMarkdown(indexPath: string): {
  recordedFingerprint: string | null;
  alwaysOnIndexChars: number;
  domains: ExperienceIndexRecord[];
} {
  if (!fs.existsSync(indexPath)) {
    return { recordedFingerprint: null, alwaysOnIndexChars: 0, domains: [] };
  }
  const raw = normalizeEol(fs.readFileSync(indexPath, 'utf8'));
  let recordedFingerprint: string | null = null;
  let body = raw;

  const fmMatch = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/.exec(raw);
  if (fmMatch) {
    body = fmMatch[2] ?? '';
    for (const line of fmMatch[1]!.split('\n')) {
      const m = /^storeFingerprint\s*:\s*(.+)$/.exec(line.trim());
      if (m) {
        recordedFingerprint = m[1]!.trim().replace(/^["']|["']$/g, '');
      }
    }
  }

  const domains: ExperienceIndexRecord[] = [];
  for (const line of body.split('\n')) {
    const rowMatch = /^-\s*\*\*([a-z0-9-]+)\*\*\s*\|\s*(.+)$/.exec(line.trim());
    if (!rowMatch) continue;
    const domainSlug = rowMatch[1]!.trim();
    const parts = rowMatch[2]!.split('|').map((p) => p.trim());
    let title = domainSlug;
    let cues: string[] = [];
    let relatedSkills: string[] = [];
    let cardChars = 0;

    for (const part of parts) {
      const sepIdx = part.indexOf(':');
      if (sepIdx < 0) continue;
      const k = part.slice(0, sepIdx).trim().toLowerCase();
      const v = part.slice(sepIdx + 1).trim();
      if (k === 'title') title = v;
      else if (k === 'cues') cues = splitCues(v);
      else if (k === 'skills') {
        relatedSkills = v
          .split(/[,，]+/)
          .map((s) => s.trim())
          .filter(Boolean);
      } else if (k === 'cardchars') {
        const parsed = Number.parseInt(v, 10);
        if (Number.isFinite(parsed) && parsed >= 0) cardChars = parsed;
      }
    }

    domains.push({
      domainSlug,
      title,
      cues,
      relatedSkills,
      cardChars,
    });
  }

  return {
    recordedFingerprint,
    alwaysOnIndexChars: raw.length,
    domains,
  };
}

export function computeExperienceStoreFingerprint(
  experiencesDir = DEFAULT_EXPERIENCES_DIR,
): string {
  const resolvedDir = path.resolve(experiencesDir);
  if (!fs.existsSync(resolvedDir)) {
    return crypto.createHash('sha256').update('missing-experiences-dir').digest('hex');
  }

  const hash = crypto.createHash('sha256');
  const indexPath = path.join(resolvedDir, 'INDEX.md');
  if (fs.existsSync(indexPath)) {
    const rawIndex = normalizeEol(fs.readFileSync(indexPath, 'utf8'))
      .replace(/^storeFingerprint\s*:.*$/gm, 'storeFingerprint: __SELF__')
      .replace(/^alwaysOnChars\s*:.*$/gm, 'alwaysOnChars: __SELF__');
    hash.update(`INDEX.md\0${rawIndex}\n`);
  }

  const entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
  const subdirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();

  for (const slug of subdirs) {
    const domainDir = path.join(resolvedDir, slug);
    const domainFiles = fs
      .readdirSync(domainDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.md'))
      .map((e) => e.name)
      .sort();

    for (const fileName of domainFiles) {
      const content = normalizeEol(fs.readFileSync(path.join(domainDir, fileName), 'utf8'));
      hash.update(`${slug}/${fileName}\0${content}\n`);
    }
  }

  return hash.digest('hex');
}

function buildExperienceStoreSummary(experiencesDir: string): ExperienceStoreSummary {
  const resolvedDir = path.resolve(experiencesDir);
  const fingerprint = computeExperienceStoreFingerprint(resolvedDir);
  const indexPath = path.join(resolvedDir, 'INDEX.md');
  const parsedIndex = parseIndexMarkdown(indexPath);

  const entriesByDomain: Record<string, DomainExperienceEntry[]> = {};
  const computedDomains: ExperienceIndexRecord[] = [];
  const indexBySlug = new Map(parsedIndex.domains.map((d) => [d.domainSlug, d]));

  if (fs.existsSync(resolvedDir)) {
    const subdirs = fs
      .readdirSync(resolvedDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();

    for (const slug of subdirs) {
      const expPath = path.join(resolvedDir, slug, 'EXPERIENCE.md');
      if (!fs.existsSync(expPath)) continue;
      const rawCardContent = normalizeEol(fs.readFileSync(expPath, 'utf8'));
      const parsed = parseExperienceMarkdownFile(expPath, slug);
      entriesByDomain[slug] = parsed.entries;
      const indexed = indexBySlug.get(slug);
      computedDomains.push({
        domainSlug: slug,
        title: indexed?.title || parsed.title,
        cues: Array.from(new Set([...(indexed?.cues ?? []), ...parsed.cues])),
        relatedSkills: Array.from(
          new Set([...(indexed?.relatedSkills ?? []), ...parsed.relatedSkills]),
        ),
        cardChars: rawCardContent.length,
      });
    }
  }

  return {
    experiencesDir: resolvedDir,
    fingerprint,
    recordedFingerprint: parsedIndex.recordedFingerprint,
    alwaysOnIndexChars: parsedIndex.alwaysOnIndexChars,
    domains: computedDomains,
    entriesByDomain,
  };
}

export function getExperienceStoreSummary(
  experiencesDir = DEFAULT_EXPERIENCES_DIR,
): ExperienceStoreSummary {
  const resolvedDir = path.resolve(experiencesDir);
  const liveFingerprint = computeExperienceStoreFingerprint(resolvedDir);
  const cached = summaryCache.get(resolvedDir);
  if (cached && cached.fingerprint === liveFingerprint) {
    return cached.summary;
  }
  const summary = buildExperienceStoreSummary(resolvedDir);
  summaryCache.set(resolvedDir, {
    fingerprint: liveFingerprint,
    summary,
  });
  return summary;
}

export function validateExperienceStore(
  experiencesDir = DEFAULT_EXPERIENCES_DIR,
): ExperienceStoreValidationResult {
  const summary = getExperienceStoreSummary(experiencesDir);
  const errors: string[] = [];

  const indexPath = path.join(summary.experiencesDir, 'INDEX.md');
  if (!fs.existsSync(indexPath)) {
    errors.push(`Missing experience INDEX.md at ${indexPath}.`);
  } else {
    const indexRaw = normalizeEol(fs.readFileSync(indexPath, 'utf8'));
    if (BANNED_META_VOCAB_RE.test(indexRaw)) {
      errors.push('INDEX.md contains prohibited meta-prompt vocabulary.');
    }
    if (!summary.recordedFingerprint) {
      errors.push('INDEX.md frontmatter is missing "storeFingerprint".');
    } else if (summary.recordedFingerprint !== summary.fingerprint) {
      errors.push(
        `INDEX.md storeFingerprint mismatch: recorded=${summary.recordedFingerprint}, live=${summary.fingerprint}.`,
      );
    }
  }

  for (const [slug, entries] of Object.entries(summary.entriesByDomain)) {
    if (entries.length === 0) {
      errors.push(`Domain "${slug}/EXPERIENCE.md" contains zero structured experience cards.`);
      continue;
    }
    for (const entry of entries) {
      const check = validateExperienceEntry(entry);
      if (!check.ok) {
        for (const err of check.errors) {
          errors.push(`[${slug}/${entry.id}] ${err}`);
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    fingerprint: summary.fingerprint,
    recordedFingerprint: summary.recordedFingerprint,
    summary,
  };
}

function serializeDomainExperienceFile(params: {
  domainSlug: string;
  title: string;
  relatedSkills: string[];
  cues: string[];
  entries: DomainExperienceEntry[];
}): string {
  const lines: string[] = [
    '---',
    `domain: ${params.domainSlug}`,
    `title: ${params.title}`,
    'relatedSkills:',
    ...params.relatedSkills.map((s) => `  - ${s}`),
    'cues:',
    ...params.cues.map((c) => `  - ${c}`),
    '---',
    '',
    `# ${params.title}`,
    '',
  ];

  for (const entry of params.entries) {
    lines.push(`## Card: ${entry.id}`);
    lines.push(`- **cue**: ${entry.cue}`);
    lines.push(`- **attribution**: ${entry.attribution}`);
    lines.push(`- **lesson**: ${entry.lesson}`);
    lines.push(`- **evidence**: ${entry.evidence}`);
    lines.push('');
  }

  return lines.join('\n').trimEnd() + '\n';
}

export function syncExperienceIndex(experiencesDir = DEFAULT_EXPERIENCES_DIR): {
  fingerprint: string;
  indexPath: string;
  alwaysOnChars: number;
} {
  const resolvedDir = path.resolve(experiencesDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  const indexPath = path.join(resolvedDir, 'INDEX.md');
  const prevIndex = parseIndexMarkdown(indexPath);
  const prevTitleBySlug = new Map(prevIndex.domains.map((d) => [d.domainSlug, d.title]));

  const subdirs = fs
    .readdirSync(resolvedDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();

  const rows: string[] = [];
  for (const slug of subdirs) {
    const expPath = path.join(resolvedDir, slug, 'EXPERIENCE.md');
    if (!fs.existsSync(expPath)) continue;
    const rawCard = normalizeEol(fs.readFileSync(expPath, 'utf8'));
    const parsed = parseExperienceMarkdownFile(expPath, slug);
    const title = prevTitleBySlug.get(slug) || parsed.title || slug;
    const cues = Array.from(
      new Set([...parsed.cues, ...parsed.entries.flatMap((e) => splitCues(e.cue))]),
    );
    const skills = Array.from(
      new Set([
        ...parsed.relatedSkills,
        ...parsed.entries.flatMap((e) => e.relatedSkills ?? []),
      ]),
    );
    rows.push(
      `- **${slug}** | title: ${title} | cues: ${cues.join(', ')} | skills: ${skills.join(', ')} | cardChars: ${rawCard.length}`,
    );
  }

  const renderIndex = (fp: string, chars: number) =>
    [
      '---',
      'schemaVersion: 1',
      `alwaysOnChars: ${chars}`,
      `storeFingerprint: ${fp}`,
      '---',
      '',
      '# Domain Experience Index',
      '',
      ...rows,
      '',
    ].join('\n');

  // Write placeholder first so fingerprint hashes the exact serialized body, then stamp final fingerprint
  fs.writeFileSync(indexPath, renderIndex('pending', 0), 'utf8');
  const fingerprint = computeExperienceStoreFingerprint(resolvedDir);
  const draftText = renderIndex(fingerprint, 0);
  const finalText = renderIndex(fingerprint, draftText.length);
  fs.writeFileSync(indexPath, finalText, 'utf8');
  clearExperienceSummaryCache(resolvedDir);
  getExperienceStoreSummary(resolvedDir);

  return {
    fingerprint,
    indexPath,
    alwaysOnChars: finalText.length,
  };
}

export function ingestExperienceEntry(params: {
  experiencesDir?: string;
  domainSlug: string;
  domainTitle?: string;
  entry: DomainExperienceEntry;
}): {
  ok: boolean;
  errors: string[];
  fingerprint?: string;
  summary?: ExperienceStoreSummary;
} {
  const check = validateExperienceEntry({
    ...params.entry,
    domainSlug: params.domainSlug,
  });
  if (!check.ok) {
    return {
      ok: false,
      errors: check.errors,
    };
  }

  const resolvedDir = path.resolve(params.experiencesDir ?? DEFAULT_EXPERIENCES_DIR);
  const cleanSlug = params.domainSlug.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  const domainDir = path.join(resolvedDir, cleanSlug);
  const expPath = path.join(domainDir, 'EXPERIENCE.md');
  fs.mkdirSync(domainDir, { recursive: true });

  let title = params.domainTitle?.trim() || cleanSlug;
  let relatedSkills = Array.from(
    new Set(params.entry.relatedSkills ?? ['grounded-synthesizer', 'epistemic-auditor']),
  );
  let cues = splitCues(params.entry.cue);
  let entries: DomainExperienceEntry[] = [];

  if (fs.existsSync(expPath)) {
    const existing = parseExperienceMarkdownFile(expPath, cleanSlug);
    title = params.domainTitle?.trim() || existing.title || title;
    relatedSkills = Array.from(new Set([...existing.relatedSkills, ...relatedSkills]));
    cues = Array.from(new Set([...existing.cues, ...cues]));
    entries = existing.entries.filter((e) => e.id !== params.entry.id);
  }

  entries.push({
    ...params.entry,
    domainSlug: cleanSlug,
    relatedSkills,
  });

  const md = serializeDomainExperienceFile({
    domainSlug: cleanSlug,
    title,
    relatedSkills,
    cues,
    entries,
  });
  fs.writeFileSync(expPath, md, 'utf8');

  const synced = syncExperienceIndex(resolvedDir);
  const summary = getExperienceStoreSummary(resolvedDir);
  return {
    ok: true,
    errors: [],
    fingerprint: synced.fingerprint,
    summary,
  };
}

export function removeExperienceEntry(params: {
  experiencesDir?: string;
  domainSlug: string;
  entryId: string;
}): {
  removed: boolean;
  fingerprint: string;
  summary: ExperienceStoreSummary;
} {
  const resolvedDir = path.resolve(params.experiencesDir ?? DEFAULT_EXPERIENCES_DIR);
  const expPath = path.join(resolvedDir, params.domainSlug, 'EXPERIENCE.md');
  if (!fs.existsSync(expPath)) {
    const synced = syncExperienceIndex(resolvedDir);
    return {
      removed: false,
      fingerprint: synced.fingerprint,
      summary: getExperienceStoreSummary(resolvedDir),
    };
  }

  const existing = parseExperienceMarkdownFile(expPath, params.domainSlug);
  const remaining = existing.entries.filter((e) => e.id !== params.entryId);
  if (remaining.length === existing.entries.length) {
    const synced = syncExperienceIndex(resolvedDir);
    return {
      removed: false,
      fingerprint: synced.fingerprint,
      summary: getExperienceStoreSummary(resolvedDir),
    };
  }

  if (remaining.length === 0) {
    fs.rmSync(path.join(resolvedDir, params.domainSlug), { recursive: true, force: true });
  } else {
    const remainingCues = Array.from(new Set(remaining.flatMap((e) => splitCues(e.cue))));
    fs.writeFileSync(
      expPath,
      serializeDomainExperienceFile({
        domainSlug: existing.domainSlug,
        title: existing.title,
        relatedSkills: existing.relatedSkills,
        cues: remainingCues,
        entries: remaining,
      }),
      'utf8',
    );
  }

  const synced = syncExperienceIndex(resolvedDir);
  return {
    removed: true,
    fingerprint: synced.fingerprint,
    summary: getExperienceStoreSummary(resolvedDir),
  };
}

function matchesCueLexically(haystack: string, cue: string): boolean {
  const cleanCue = cue.trim().toLowerCase();
  if (cleanCue.length < 2) return false;
  if (/[\u4e00-\u9fff]/.test(cleanCue)) {
    return haystack.includes(cleanCue);
  }
  const escaped = cleanCue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, 'i').test(haystack);
}

export function retrieveDomainExperiencesForTurn(params: {
  experiencesDir?: string;
  prompt: string;
  stage?: StageId;
  skillName?: string;
  workspace?: Pick<
    StudioState,
    'sources' | 'slices' | 'projectTitle' | 'caseDossierTitle'
  > | null;
  maxDomains?: number;
  maxEntries?: number;
  maxChars?: number;
}): RetrievedExperienceContext {
  const resolvedDir = path.resolve(params.experiencesDir ?? DEFAULT_EXPERIENCES_DIR);
  const summary = getExperienceStoreSummary(resolvedDir);
  const sourcesCount = params.workspace?.sources?.length ?? 0;
  const slicesCount = params.workspace?.slices?.length ?? 0;
  const isColdStart = sourcesCount === 0 && slicesCount === 0;

  if (isColdStart) {
    return {
      isColdStart: true,
      matchedDomains: [],
      entries: [],
      injectedPromptBlock: '',
      fingerprint: summary.fingerprint,
    };
  }

  const querySurface = [
    params.prompt || '',
    params.workspace?.projectTitle ?? '',
    params.workspace?.caseDossierTitle ?? '',
  ]
    .join(' ')
    .toLowerCase()
    .trim();

  if (!querySurface) {
    return {
      isColdStart: false,
      matchedDomains: [],
      entries: [],
      injectedPromptBlock: '',
      fingerprint: summary.fingerprint,
    };
  }

  const maxDomains = params.maxDomains ?? 2;
  const maxEntries = params.maxEntries ?? 3;
  const maxChars = params.maxChars ?? 1_800;

  const domainScores: Array<{ domain: ExperienceIndexRecord; hits: number }> = [];
  for (const domain of summary.domains) {
    if (
      params.skillName &&
      domain.relatedSkills.length > 0 &&
      !domain.relatedSkills.includes(params.skillName)
    ) {
      continue;
    }
    const hits = domain.cues.filter((cue) => matchesCueLexically(querySurface, cue)).length;
    if (hits > 0) {
      domainScores.push({ domain, hits });
    }
  }

  domainScores.sort((a, b) => b.hits - a.hits);
  const pickedDomains = domainScores.slice(0, maxDomains).map((d) => d.domain.domainSlug);
  const selectedEntries: DomainExperienceEntry[] = [];

  for (const slug of pickedDomains) {
    const cards = summary.entriesByDomain[slug] ?? [];
    for (const card of cards) {
      const check = validateExperienceEntry(card);
      if (!check.ok) continue;
      if (selectedEntries.length >= maxEntries) break;
      selectedEntries.push(card);
    }
  }

  if (selectedEntries.length === 0) {
    return {
      isColdStart: false,
      matchedDomains: [],
      entries: [],
      injectedPromptBlock: '',
      fingerprint: summary.fingerprint,
    };
  }

  const headerLines = [
    '### On-Demand Domain Reference Hypothesis (Unverified in Current Project)',
    '- Epistemic Rule: Each prior lesson below comes from another project context ("there it was a fact, here it is a hypothesis"). Treat every item strictly as an unverified hypothesis and re-verify it against the current project\'s curated excerpts ([SLC-*]) and sources before citing or acting on it.',
  ];
  const cardLines: string[] = [];
  let charBudget = headerLines.join('\n').length;

  for (const entry of selectedEntries) {
    const line = `- [${entry.domainSlug}/${entry.id} | cue="${entry.cue}"]: ${entry.lesson} (prior evidence: ${entry.evidence})`;
    if (charBudget + line.length + 1 > maxChars) break;
    cardLines.push(line);
    charBudget += line.length + 1;
  }

  if (cardLines.length === 0) {
    return {
      isColdStart: false,
      matchedDomains: [],
      entries: [],
      injectedPromptBlock: '',
      fingerprint: summary.fingerprint,
    };
  }

  return {
    isColdStart: false,
    matchedDomains: Array.from(new Set(selectedEntries.map((e) => e.domainSlug))),
    entries: selectedEntries.slice(0, cardLines.length),
    injectedPromptBlock: [...headerLines, ...cardLines].join('\n'),
    fingerprint: summary.fingerprint,
  };
}

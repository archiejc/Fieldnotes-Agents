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
  domainTitle?: string;
  cue: string;
  lesson: string;
  evidence: string;
  attribution: string;
  relatedSkills?: string[];
  verdict?: unknown;
  status?: unknown;
  decision?: unknown;
  attributionVerdict?: unknown;
  changedFactors?: unknown;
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
  recordedAlwaysOnChars: number | null;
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
  storeValid: boolean;
  matchedDomains: string[];
  entries: DomainExperienceEntry[];
  injectedPromptBlock: string;
  fingerprint: string;
}

export const SAFE_DOMAIN_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SAFE_ENTRY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const SAFE_SKILL_IDENTIFIER_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const MAX_DOMAIN_SLUG_CHARS = 64;
export const MAX_DOMAIN_TITLE_CHARS = 80;
export const MAX_ENTRY_ID_CHARS = 64;
export const MAX_RELATED_SKILLS = 8;
export const MAX_SKILL_IDENTIFIER_CHARS = 48;
export const MAX_CUE_CHARS = 220;
export const MAX_LESSON_CHARS = 360;
export const MAX_EVIDENCE_CHARS = 360;

const DEFAULT_EXPERIENCES_DIR = path.resolve(
  fileURLToPath(new URL('../../.agents/experiences', import.meta.url)),
);
const DEFAULT_RULES_DIR = path.resolve(
  fileURLToPath(new URL('../../.agents/rules', import.meta.url)),
);
const REPO_ALWAYS_ON_HARD_CAP = 8_000;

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
  'rejected',
  'inconclusive',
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
  'trust me',
  'works',
  'ok',
  'good',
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
  ['Judge', 'findings', 'on', 'the', 'rendered', 'result'].join(' '),
  '"' + ['passed', 'count'].join('_') + '"',
  '"' + ['pass', 'rate'].join('_') + '"',
  '"' + ['test', 'pass', 'rate'].join('_') + '"',
  ['RUBRICS', 'json'].join('.'),
  ['--', 'dangerously', 'bypass', 'approvals', 'and', 'sandbox'].join('-'),
];

const PRIVATE_ID_LEAK_RE =
  /(?:CASE[-_# ]?\d+|\b(?:PROJ|PRJ|SRC|SLC|ANC|MSG|ART|REL|TR|NODE)-[A-Za-z0-9_-]{1,}|\bnode-[a-z0-9]{4,}-[a-z0-9-]+\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b)/i;

const PII_AND_PATH_LEAK_RE =
  /(?:[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|(?:^|[\s(])(?:\+?\d[\d\s().-]{8,}\d)(?=$|[\s),.!?])|(?:\/Users\/|\/home\/|\/var\/|\/tmp\/|[A-Z]:\\))/i;

const UNVERIFIED_OR_PRIVATE_CONTENT_RE =
  /\b(?:unverified\s+claim|unconfirmed\s+rumor|private\s+project\s+verbatim|raw\s+private\s+quote)\b|未经核实|未核实结论|私密原文/i;

const UNQUOTED_ORAL_TRANSCRIPT_RE =
  /(?:\b(?:I\s+(?:was|went|saw|heard|told|asked|felt|worked|lived|walked|noticed|checked|said\s+to)|my\s+(?:supervisor|foreman|manager|neighbor|wife|husband|colleague)\s+(?:told|said|asked)|we\s+(?:were\s+standing|walked\s+over|heard\s+(?:it|the))|interviewee\s+(?:said|stated|replied|explained)|respondent\s+(?:said|stated|replied)|oral\s+transcript\s*:)\b|我(?:当时|那天|就跟他说|自己在现场|听到他说|看到那边)|受访者(?:原话|说|表示|提到)\s*[:：]|访谈(?:原话|实录|逐字稿)\s*[:：]|^\s*(?:Speaker|Interviewee|Participant|Q|A|受访者|访谈员)\s*\d*\s*[:：]|\b\d{1,2}:\d{2}(?::\d{2})?\b[\s\S]{0,60}\b(?:said|told|buzz|flicker|outage|停电|闪烁|说)\b)/im;

const SECRET_LEAK_RE =
  new RegExp(
    [
      'AIza[0-9A-Za-z_-]{20,}',
      'sk-(?:ant-api03-|proj-|live-|test-|svcacct-)?[A-Za-z0-9_-]{12,}',
      'gh[pousr]_[A-Za-z0-9_]{16,}',
      'github_pat_[A-Za-z0-9_]{16,}',
      'AKIA[0-9A-Z]{16}',
      'Bearer\\s+[A-Za-z0-9._-]{12,}',
      '(?:api[_-]?key|secret|token|password)\\s*[:=]\\s*[\'"]?[A-Za-z0-9._-]{10,}',
      '-----BEGIN\\s+(?:RSA\\s+|EC\\s+|OPENSSH\\s+|PRIVATE\\s+)?KEY-----',
    ].join('|'),
    'i',
  );

const HAS_CONTRAST_COMPARISON_RE =
  /\b(?:baseline|prior|without|before|compared|contrasted|contrast|delta|versus|vs\.?|instead\s+of|rather\s+than|whereas|when\s+[a-z0-9_-]+)\b|基线|相比|对比|对照|未区分|此前|原本|而非/i;

const HAS_VERIFIABLE_OUTCOME_RE =
  /\b(?:eliminated|prevented|reduced|resolved|avoided|preserved|retained|matched|distinct|separated|isolated|grounded|improved|zero\s+dangling|zero\s+false)\b|消除|避免|防止|降低|保留|匹配|区分|隔离|零悬空/i;

const summaryCache = new Map<string, { cacheKey: string; summary: ExperienceStoreSummary }>();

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

export function validateDomainSlugStrict(rawSlug: unknown): {
  ok: boolean;
  slug: string;
  error?: string;
} {
  if (typeof rawSlug !== 'string') {
    return { ok: false, slug: '', error: 'domainSlug must be a non-empty string.' };
  }
  if (rawSlug !== rawSlug.trim() || rawSlug !== rawSlug.normalize('NFKC')) {
    return {
      ok: false,
      slug: '',
      error: `Invalid domainSlug "${rawSlug}": whitespace or Unicode normalization differences are rejected.`,
    };
  }
  if (!rawSlug || rawSlug.length > MAX_DOMAIN_SLUG_CHARS) {
    return {
      ok: false,
      slug: '',
      error: `Invalid domainSlug length (1..${MAX_DOMAIN_SLUG_CHARS} chars required).`,
    };
  }
  if (
    rawSlug.includes('..') ||
    rawSlug.includes('/') ||
    rawSlug.includes('\\') ||
    !SAFE_DOMAIN_SLUG_RE.test(rawSlug)
  ) {
    return {
      ok: false,
      slug: '',
      error: `Unsafe domainSlug "${rawSlug}": only lowercase ASCII alphanumeric hyphens matching ${SAFE_DOMAIN_SLUG_RE.source} are permitted.`,
    };
  }
  return { ok: true, slug: rawSlug };
}

function assertPathContainedWithinRoot(rootDir: string, candidatePath: string): void {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(candidatePath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (
    !rel ||
    rel === '.' ||
    rel.startsWith('..') ||
    path.isAbsolute(rel)
  ) {
    throw new Error(`Experience store path escapes root directory: ${candidatePath}`);
  }

  if (!fs.existsSync(resolvedRoot)) {
    return;
  }
  const rootStat = fs.lstatSync(resolvedRoot);
  if (rootStat.isSymbolicLink()) {
    throw new Error(`Experience store root cannot be a symlink: ${resolvedRoot}`);
  }
  const rootReal = fs.realpathSync(resolvedRoot);
  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = resolvedRoot;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    if (!fs.existsSync(cursor)) {
      if (fs.lstatSyncNoThrow?.(cursor)?.isSymbolicLink()) {
        throw new Error(`Symlink escape rejected in experience store: ${cursor}`);
      }
      continue;
    }
    const stat = fs.lstatSync(cursor);
    if (stat.isSymbolicLink()) {
      throw new Error(`Symlink entry rejected in experience store: ${cursor}`);
    }
    const realCursor = fs.realpathSync(cursor);
    if (realCursor !== rootReal && !realCursor.startsWith(rootReal + path.sep)) {
      throw new Error(`Resolved experience path escapes store root: ${cursor}`);
    }
  }
}

declare module 'node:fs' {
  function lstatSyncNoThrow(path: string): fs.Stats | undefined;
}

function checkSharedSafetyRules(text: string, fieldLabel: string, errors: string[]): void {
  if (SECRET_LEAK_RE.test(text)) {
    errors.push(`Experience ${fieldLabel} rejected: credential or API key pattern detected.`);
  }
  if (PRIVATE_ID_LEAK_RE.test(text)) {
    errors.push(
      `Experience ${fieldLabel} rejected: project/record identifier (CASE/PROJ/SRC/SLC/REL/NODE/UUID) prohibited.`,
    );
  }
  if (PII_AND_PATH_LEAK_RE.test(text)) {
    errors.push(
      `Experience ${fieldLabel} rejected: PII (email/phone) or filesystem path detected.`,
    );
  }
  if (UNVERIFIED_OR_PRIVATE_CONTENT_RE.test(text)) {
    errors.push(
      `Experience ${fieldLabel} rejected: private verbatim excerpts or unverified claims are prohibited.`,
    );
  }
  if (BANNED_META_VOCAB_RE.test(text)) {
    errors.push(
      `Experience ${fieldLabel} rejected: contains prohibited meta-prompt vocabulary.`,
    );
  }
  for (const marker of GRADER_MARKER_FRAGMENTS) {
    if (text.includes(marker)) {
      errors.push(`Experience ${fieldLabel} rejected: prohibited marker "${marker}" detected.`);
    }
  }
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

  if (entry.domainSlug !== undefined) {
    const slugCheck = validateDomainSlugStrict(entry.domainSlug);
    if (!slugCheck.ok && slugCheck.error) {
      errors.push(slugCheck.error);
    }
  }

  const entryId = typeof entry.id === 'string' ? entry.id.trim() : '';
  if (!entryId || entryId.length > MAX_ENTRY_ID_CHARS || !SAFE_ENTRY_ID_RE.test(entryId)) {
    errors.push(
      `Experience entry "id" invalid (expected 1..${MAX_ENTRY_ID_CHARS} safe identifier chars without slashes).`,
    );
  }

  const domainTitle = typeof entry.domainTitle === 'string' ? entry.domainTitle.trim() : '';
  if (entry.domainTitle !== undefined) {
    if (!domainTitle || domainTitle.length > MAX_DOMAIN_TITLE_CHARS || /[\r\n|]/.test(domainTitle)) {
      errors.push(
        `Experience "domainTitle" must be 1..${MAX_DOMAIN_TITLE_CHARS} single-line characters without pipe delimiters.`,
      );
    } else {
      checkSharedSafetyRules(domainTitle, 'domainTitle', errors);
    }
  }

  if (entry.relatedSkills !== undefined) {
    if (!Array.isArray(entry.relatedSkills)) {
      errors.push('Experience "relatedSkills" must be an array of safe skill identifiers.');
    } else {
      if (entry.relatedSkills.length > MAX_RELATED_SKILLS) {
        errors.push(`Experience "relatedSkills" exceeds max count (${MAX_RELATED_SKILLS}).`);
      }
      for (const rawSkill of entry.relatedSkills) {
        if (typeof rawSkill !== 'string') {
          errors.push('Experience "relatedSkills" contains a non-string skill entry.');
          continue;
        }
        const skillTrimmed = rawSkill.trim();
        if (
          rawSkill !== skillTrimmed ||
          !skillTrimmed ||
          skillTrimmed.length > MAX_SKILL_IDENTIFIER_CHARS ||
          !SAFE_SKILL_IDENTIFIER_RE.test(skillTrimmed)
        ) {
          errors.push(
            `Experience relatedSkills identifier "${rawSkill}" rejected: only lowercase alphanumeric hyphen identifiers (<= ${MAX_SKILL_IDENTIFIER_CHARS} chars) are permitted.`,
          );
        } else {
          checkSharedSafetyRules(skillTrimmed, 'relatedSkills', errors);
        }
      }
    }
  }

  const cue = typeof entry.cue === 'string' ? entry.cue.trim() : '';
  const lesson = typeof entry.lesson === 'string' ? entry.lesson.trim() : '';
  const evidence = typeof entry.evidence === 'string' ? entry.evidence.trim() : '';
  const attribution = typeof entry.attribution === 'string' ? entry.attribution.trim() : '';

  if (!cue || cue.length < 4 || STUB_VALUES.has(cue.toLowerCase())) {
    errors.push('Experience entry requires a concrete, non-empty "cue" field (>= 4 chars).');
  } else if (cue.length > MAX_CUE_CHARS) {
    errors.push(`Experience "cue" exceeds max length (${MAX_CUE_CHARS} chars).`);
  }

  if (!lesson || lesson.length < 12 || STUB_VALUES.has(lesson.toLowerCase())) {
    errors.push('Experience entry requires a concrete, non-empty "lesson" field (>= 12 chars).');
  } else if (lesson.length > MAX_LESSON_CHARS) {
    errors.push(`Experience "lesson" exceeds max length (${MAX_LESSON_CHARS} chars).`);
  }

  if (!evidence || evidence.length < 45 || STUB_VALUES.has(evidence.toLowerCase())) {
    errors.push(
      'Experience entry requires a substantive, non-empty contrastive "evidence" field (>= 45 chars).',
    );
  } else if (evidence.length > MAX_EVIDENCE_CHARS) {
    errors.push(`Experience "evidence" exceeds max length (${MAX_EVIDENCE_CHARS} chars).`);
  } else if (
    !HAS_CONTRAST_COMPARISON_RE.test(evidence) ||
    !HAS_VERIFIABLE_OUTCOME_RE.test(evidence)
  ) {
    errors.push(
      'Experience "evidence" rejected: must contain structured baseline-vs-improved comparison plus verifiable outcome.',
    );
  }

  const normalizedAttr = attribution.toLowerCase();
  if (!attribution) {
    errors.push('Experience entry requires an explicit positive "attribution" field.');
  } else if (
    REJECTED_ATTRIBUTION_TOKENS.has(normalizedAttr) ||
    !(POSITIVE_ATTRIBUTION_KINDS as ReadonlyArray<string>).includes(attribution)
  ) {
    errors.push(
      `Experience attribution "${attribution}" rejected: only clean positive attributions (${POSITIVE_ATTRIBUTION_KINDS.join(', ')}) are permitted.`,
    );
  }

  // Reject contradictory attribution metadata fields (e.g. attribution="clean_win" with verdict="confounded")
  const conflictCandidates = [
    entry.verdict,
    entry.status,
    entry.decision,
    entry.attributionVerdict,
  ].filter((v) => v !== undefined && v !== null && String(v).trim() !== '');
  for (const metaVal of conflictCandidates) {
    const rawStr = String(metaVal).trim().toLowerCase();
    if (
      REJECTED_ATTRIBUTION_TOKENS.has(rawStr) ||
      (/\b(?:confounded|no_entry|harmful|negative|regression|rejected|unsafe|failed|keep_base|inconclusive)\b/i.test(
        rawStr,
      )) ||
      (attribution &&
        !(POSITIVE_ATTRIBUTION_KINDS as ReadonlyArray<string>).includes(String(metaVal).trim()) &&
        rawStr !== 'clean' &&
        rawStr !== 'verified' &&
        rawStr !== 'positive' &&
        rawStr !== 'accepted' &&
        rawStr !== 'passed')
    ) {
      errors.push(
        `Experience attribution conflict rejected: conflicting field value "${String(metaVal)}" alongside attribution="${attribution}".`,
      );
    }
  }
  if (Array.isArray(entry.changedFactors) && entry.changedFactors.length > 1) {
    errors.push(
      'Experience attribution rejected: multiple simultaneous changedFactors cannot claim clean single-factor attribution.',
    );
  }

  const textFields = [entryId, entry.domainSlug ?? '', domainTitle, cue, lesson, evidence].join('\n');
  if (/\bconfounded\b|\bno_entry\b|混杂归因|无干净对照/i.test(textFields)) {
    errors.push(
      'Experience content rejected: confounded or NO_ENTRY attribution markers must never enter EXPERIENCE.md.',
    );
  }

  checkSharedSafetyRules(textFields, 'fields', errors);

  if (
    /"[^"\n]{32,}"|\u201c[^\u201d\n]{32,}\u201d|\u300c[^\u300d\n]{32,}\u300d|^\s*>/m.test(
      `${lesson}\n${evidence}`,
    )
  ) {
    errors.push(
      'Experience content rejected: verbatim quotes (>= 32 chars) or blockquote excerpts are prohibited.',
    );
  }

  if (UNQUOTED_ORAL_TRANSCRIPT_RE.test(`${cue}\n${lesson}\n${evidence}`)) {
    errors.push(
      'Experience content rejected: raw oral interview testimony or transcript lines cannot be persisted.',
    );
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

function parseExperienceMarkdownFile(
  filePath: string,
  expectedSlug: string,
): {
  domainSlug: string;
  headerDomainSlug: string | null;
  title: string;
  relatedSkills: string[];
  cues: string[];
  entries: DomainExperienceEntry[];
} {
  const raw = normalizeEol(fs.readFileSync(filePath, 'utf8'));
  let headerDomainSlug: string | null = null;
  let title = expectedSlug;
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
      if (key === 'domain' && val) headerDomainSlug = val;
      else if (key === 'title' && val) title = val;
      else if (key === 'relatedSkills' && !val) activeList = 'relatedSkills';
      else if (key === 'cues' && !val) activeList = 'cues';
    }
  }

  const domainSlug = headerDomainSlug ?? expectedSlug;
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
      domainTitle: title,
      cue,
      lesson,
      evidence,
      attribution,
      relatedSkills: cardSkills ?? relatedSkills,
    });
  }

  return {
    domainSlug,
    headerDomainSlug,
    title,
    relatedSkills,
    cues: topCues.length > 0 ? topCues : entries.flatMap((e) => splitCues(e.cue)),
    entries,
  };
}

function parseIndexMarkdown(indexPath: string): {
  recordedFingerprint: string | null;
  recordedAlwaysOnChars: number | null;
  alwaysOnIndexChars: number;
  rawContent: string;
  domains: ExperienceIndexRecord[];
} {
  if (!fs.existsSync(indexPath)) {
    return {
      recordedFingerprint: null,
      recordedAlwaysOnChars: null,
      alwaysOnIndexChars: 0,
      rawContent: '',
      domains: [],
    };
  }
  const raw = normalizeEol(fs.readFileSync(indexPath, 'utf8'));
  let recordedFingerprint: string | null = null;
  let recordedAlwaysOnChars: number | null = null;
  let body = raw;

  const fmMatch = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/.exec(raw);
  if (fmMatch) {
    body = fmMatch[2] ?? '';
    for (const line of fmMatch[1]!.split('\n')) {
      const fpMatch = /^storeFingerprint\s*:\s*(.+)$/.exec(line.trim());
      if (fpMatch) {
        recordedFingerprint = fpMatch[1]!.trim().replace(/^["']|["']$/g, '');
      }
      const charsMatch = /^alwaysOnChars\s*:\s*(\d+)$/.exec(line.trim());
      if (charsMatch) {
        const parsed = Number.parseInt(charsMatch[1]!, 10);
        if (Number.isFinite(parsed)) {
          recordedAlwaysOnChars = parsed;
        }
      }
    }
  }

  const domains: ExperienceIndexRecord[] = [];
  for (const line of body.split('\n')) {
    const rowMatch = /^-\s*\*\*([^\s*]+)\*\*\s*\|\s*(.+)$/.exec(line.trim());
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
    recordedAlwaysOnChars,
    alwaysOnIndexChars: raw.length,
    rawContent: raw,
    domains,
  };
}

function computeLiveDiskCacheKey(resolvedDir: string): string {
  if (!fs.existsSync(resolvedDir)) {
    return 'missing-experiences-dir';
  }
  const hash = crypto.createHash('sha256');
  const indexPath = path.join(resolvedDir, 'INDEX.md');
  if (fs.existsSync(indexPath)) {
    try {
      const lst = fs.lstatSync(indexPath);
      const raw = fs.readFileSync(indexPath, 'utf8');
      hash.update(`INDEX\0${lst.size}\0${lst.mtimeMs}\0${raw}\n`);
    } catch {
      hash.update('INDEX\0unreadable\n');
    }
  }
  const subdirs = fs
    .readdirSync(resolvedDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  for (const slug of subdirs) {
    const expPath = path.join(resolvedDir, slug, 'EXPERIENCE.md');
    if (!fs.existsSync(expPath)) continue;
    try {
      const lst = fs.lstatSync(expPath);
      const raw = fs.readFileSync(expPath, 'utf8');
      hash.update(`${slug}\0${lst.isSymbolicLink() ? 'sym' : 'file'}\0${lst.size}\0${lst.mtimeMs}\0${raw}\n`);
    } catch {
      hash.update(`${slug}\0unreadable\n`);
    }
  }
  return hash.digest('hex');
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
      // Only indexed records contribute cues cleanly via INDEX.md whitelist
      computedDomains.push({
        domainSlug: slug,
        title: indexed?.title || parsed.title,
        cues: indexed ? indexed.cues : [],
        relatedSkills: indexed ? indexed.relatedSkills : parsed.relatedSkills,
        cardChars: rawCardContent.length,
      });
    }
  }

  return {
    experiencesDir: resolvedDir,
    fingerprint,
    recordedFingerprint: parsedIndex.recordedFingerprint,
    recordedAlwaysOnChars: parsedIndex.recordedAlwaysOnChars,
    alwaysOnIndexChars: parsedIndex.alwaysOnIndexChars,
    domains: computedDomains,
    entriesByDomain,
  };
}

export function getExperienceStoreSummary(
  experiencesDir = DEFAULT_EXPERIENCES_DIR,
): ExperienceStoreSummary {
  const resolvedDir = path.resolve(experiencesDir);
  const cacheKey = computeLiveDiskCacheKey(resolvedDir);
  const cached = summaryCache.get(resolvedDir);
  if (cached && cached.cacheKey === cacheKey) {
    return cached.summary;
  }
  const summary = buildExperienceStoreSummary(resolvedDir);
  summaryCache.set(resolvedDir, {
    cacheKey,
    summary,
  });
  return summary;
}

export function validateExperienceStore(
  experiencesDir = DEFAULT_EXPERIENCES_DIR,
): ExperienceStoreValidationResult {
  const resolvedDir = path.resolve(experiencesDir);
  const summary = getExperienceStoreSummary(resolvedDir);
  const errors: string[] = [];

  if (fs.existsSync(resolvedDir)) {
    if (fs.lstatSync(resolvedDir).isSymbolicLink()) {
      errors.push(`Experiences root directory cannot be a symlink: ${resolvedDir}`);
    } else {
      const dirEntries = fs.readdirSync(resolvedDir, { withFileTypes: true });
      for (const dirEntry of dirEntries) {
        if (dirEntry.isSymbolicLink()) {
          errors.push(`Symlink entry "${dirEntry.name}" is prohibited inside .agents/experiences.`);
          continue;
        }
        if (dirEntry.isDirectory()) {
          const slugCheck = validateDomainSlugStrict(dirEntry.name);
          if (!slugCheck.ok && slugCheck.error) {
            errors.push(`Invalid domain directory "${dirEntry.name}": ${slugCheck.error}`);
          }
          const expPath = path.join(resolvedDir, dirEntry.name, 'EXPERIENCE.md');
          if (fs.existsSync(expPath) && fs.lstatSync(expPath).isSymbolicLink()) {
            errors.push(`Symlink EXPERIENCE.md is prohibited inside "${dirEntry.name}".`);
          }
        }
      }
    }
  }

  const indexPath = path.join(resolvedDir, 'INDEX.md');
  const parsedIndex = parseIndexMarkdown(indexPath);

  if (!fs.existsSync(indexPath)) {
    errors.push(`Missing experience INDEX.md at ${indexPath}.`);
  } else {
    if (fs.lstatSync(indexPath).isSymbolicLink()) {
      errors.push('INDEX.md cannot be a symlink.');
    }
    const indexRaw = parsedIndex.rawContent;
    checkSharedSafetyRules(indexRaw, 'INDEX.md', errors);

    if (!summary.recordedFingerprint) {
      errors.push('INDEX.md frontmatter is missing "storeFingerprint".');
    } else if (!/^[0-9a-f]{64}$/i.test(summary.recordedFingerprint)) {
      errors.push(`INDEX.md storeFingerprint format invalid: "${summary.recordedFingerprint}".`);
    } else if (summary.recordedFingerprint !== summary.fingerprint) {
      errors.push(
        `INDEX.md storeFingerprint mismatch: recorded=${summary.recordedFingerprint}, live=${summary.fingerprint}.`,
      );
    }

    if (summary.recordedAlwaysOnChars === null) {
      errors.push('INDEX.md frontmatter is missing integer "alwaysOnChars".');
    } else if (summary.recordedAlwaysOnChars !== indexRaw.length) {
      errors.push(
        `INDEX.md alwaysOnChars mismatch: recorded=${summary.recordedAlwaysOnChars}, actual=${indexRaw.length}.`,
      );
    }

    const diskSlugs = new Set(Object.keys(summary.entriesByDomain));
    const indexedBySlug = new Map(parsedIndex.domains.map((d) => [d.domainSlug, d]));

    for (const row of parsedIndex.domains) {
      const slugCheck = validateDomainSlugStrict(row.domainSlug);
      if (!slugCheck.ok && slugCheck.error) {
        errors.push(`INDEX.md row slug invalid: ${slugCheck.error}`);
      }
      if (!diskSlugs.has(row.domainSlug)) {
        errors.push(`INDEX.md references missing domain card "${row.domainSlug}/EXPERIENCE.md".`);
      } else {
        const computed = summary.domains.find((d) => d.domainSlug === row.domainSlug);
        if (computed && row.cardChars !== computed.cardChars) {
          errors.push(
            `INDEX.md cardChars mismatch for "${row.domainSlug}": recorded=${row.cardChars}, actual=${computed.cardChars}.`,
          );
        }
      }
      for (const skill of row.relatedSkills) {
        if (!SAFE_SKILL_IDENTIFIER_RE.test(skill) || skill.length > MAX_SKILL_IDENTIFIER_CHARS) {
          errors.push(`INDEX.md row "${row.domainSlug}" contains invalid skill "${skill}".`);
        }
      }
    }

    for (const diskSlug of diskSlugs) {
      if (!indexedBySlug.has(diskSlug)) {
        errors.push(
          `On-disk experience card "${diskSlug}/EXPERIENCE.md" is missing from INDEX.md whitelist.`,
        );
      }
    }
  }

  for (const [slug, entries] of Object.entries(summary.entriesByDomain)) {
    const expPath = path.join(resolvedDir, slug, 'EXPERIENCE.md');
    const parsedFile = parseExperienceMarkdownFile(expPath, slug);
    if (parsedFile.headerDomainSlug && parsedFile.headerDomainSlug !== slug) {
      errors.push(
        `Domain header "${parsedFile.headerDomainSlug}" inside "${slug}/EXPERIENCE.md" does not match directory slug "${slug}".`,
      );
    }
    if (entries.length === 0) {
      errors.push(`Domain "${slug}/EXPERIENCE.md" contains zero structured experience cards.`);
      continue;
    }
    for (const entry of entries) {
      const check = validateExperienceEntry({
        ...entry,
        domainTitle: parsedFile.title,
      });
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

function renderIndexMarkdownWithFixedPointChars(
  rows: ReadonlyArray<string>,
  fp: string,
): string {
  const render = (chars: number) =>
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

  let prevLen = 0;
  let rendered = render(prevLen);
  for (let i = 0; i < 4; i += 1) {
    if (rendered.length === prevLen) break;
    prevLen = rendered.length;
    rendered = render(prevLen);
  }
  return rendered;
}

function buildIndexRowForParsedCard(params: {
  slug: string;
  title: string;
  cues: ReadonlyArray<string>;
  relatedSkills: ReadonlyArray<string>;
  cardLength: number;
}): string {
  return `- **${params.slug}** | title: ${params.title} | cues: ${params.cues.join(', ')} | skills: ${params.relatedSkills.join(', ')} | cardChars: ${params.cardLength}`;
}

function measureRulesCharsForDir(rulesDir: string): number {
  if (!fs.existsSync(rulesDir)) {
    return 0;
  }
  let total = 0;
  for (const file of fs.readdirSync(rulesDir).sort()) {
    if (!file.endsWith('.md')) continue;
    const p = path.join(rulesDir, file);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) {
      total += fs.readFileSync(p, 'utf8').length;
    }
  }
  return total;
}

export function syncExperienceIndex(experiencesDir = DEFAULT_EXPERIENCES_DIR): {
  fingerprint: string;
  indexPath: string;
  alwaysOnChars: number;
} {
  const resolvedDir = path.resolve(experiencesDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  const indexPath = path.join(resolvedDir, 'INDEX.md');
  assertPathContainedWithinRoot(resolvedDir, indexPath);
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
      buildIndexRowForParsedCard({
        slug,
        title,
        cues,
        relatedSkills: skills,
        cardLength: rawCard.length,
      }),
    );
  }

  // Write placeholder with exact row body first so computeExperienceStoreFingerprint hashes the exact body
  fs.writeFileSync(indexPath, renderIndexMarkdownWithFixedPointChars(rows, '0'.repeat(64)), 'utf8');
  const fingerprint = computeExperienceStoreFingerprint(resolvedDir);
  const finalText = renderIndexMarkdownWithFixedPointChars(rows, fingerprint);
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
  rulesDir?: string;
  rulesCharsOverride?: number;
  maxRepoAlwaysOnChars?: number;
  domainSlug: string;
  domainTitle?: string;
  entry: DomainExperienceEntry;
}): {
  ok: boolean;
  errors: string[];
  fingerprint?: string;
  summary?: ExperienceStoreSummary;
} {
  const slugCheck = validateDomainSlugStrict(params.domainSlug);
  if (!slugCheck.ok) {
    return {
      ok: false,
      errors: [slugCheck.error ?? `Invalid domainSlug "${params.domainSlug}".`],
    };
  }
  const cleanSlug = slugCheck.slug;

  if (params.entry.domainSlug && params.entry.domainSlug !== cleanSlug) {
    return {
      ok: false,
      errors: [
        `Mismatched entry.domainSlug "${params.entry.domainSlug}" vs target "${cleanSlug}".`,
      ],
    };
  }

  const check = validateExperienceEntry({
    ...params.entry,
    domainSlug: cleanSlug,
    domainTitle: params.domainTitle ?? params.entry.domainTitle ?? cleanSlug,
  });
  if (!check.ok) {
    return {
      ok: false,
      errors: check.errors,
    };
  }

  const resolvedDir = path.resolve(params.experiencesDir ?? DEFAULT_EXPERIENCES_DIR);
  const domainDir = path.join(resolvedDir, cleanSlug);
  const expPath = path.join(domainDir, 'EXPERIENCE.md');

  try {
    assertPathContainedWithinRoot(resolvedDir, domainDir);
    assertPathContainedWithinRoot(resolvedDir, expPath);
  } catch (err) {
    return {
      ok: false,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }

  // Check loose normalization collisions with existing domain folders (e.g. a-b vs ab)
  if (fs.existsSync(resolvedDir) && !fs.existsSync(domainDir)) {
    const normalizedLoose = cleanSlug.replace(/-/g, '');
    const existingDirs = fs
      .readdirSync(resolvedDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    const collision = existingDirs.find(
      (d) => d !== cleanSlug && d.toLowerCase().replace(/-/g, '') === normalizedLoose,
    );
    if (collision) {
      return {
        ok: false,
        errors: [
          `Slug normalization collision rejected: "${cleanSlug}" collides with existing domain "${collision}".`,
        ],
      };
    }
  }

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

  // Atomic pre-write budget gate: construct prospective INDEX.md completely in memory first
  const prospectiveRows: string[] = [];
  const existingIndexPath = path.join(resolvedDir, 'INDEX.md');
  const prevTitleBySlug = new Map(
    parseIndexMarkdown(existingIndexPath).domains.map((d) => [d.domainSlug, d.title]),
  );
  const existingSubdirs = fs.existsSync(resolvedDir)
    ? fs
        .readdirSync(resolvedDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
    : [];
  const allCandidateSlugs = Array.from(new Set([...existingSubdirs, cleanSlug])).sort();

  for (const slug of allCandidateSlugs) {
    if (slug === cleanSlug) {
      prospectiveRows.push(
        buildIndexRowForParsedCard({
          slug: cleanSlug,
          title,
          cues,
          relatedSkills,
          cardLength: md.length,
        }),
      );
      continue;
    }
    const otherExpPath = path.join(resolvedDir, slug, 'EXPERIENCE.md');
    if (!fs.existsSync(otherExpPath)) continue;
    const rawCard = normalizeEol(fs.readFileSync(otherExpPath, 'utf8'));
    const parsed = parseExperienceMarkdownFile(otherExpPath, slug);
    const otherTitle = prevTitleBySlug.get(slug) || parsed.title || slug;
    const otherCues = Array.from(
      new Set([...parsed.cues, ...parsed.entries.flatMap((e) => splitCues(e.cue))]),
    );
    const otherSkills = Array.from(
      new Set([
        ...parsed.relatedSkills,
        ...parsed.entries.flatMap((e) => e.relatedSkills ?? []),
      ]),
    );
    prospectiveRows.push(
      buildIndexRowForParsedCard({
        slug,
        title: otherTitle,
        cues: otherCues,
        relatedSkills: otherSkills,
        cardLength: rawCard.length,
      }),
    );
  }

  const prospectiveIndexText = renderIndexMarkdownWithFixedPointChars(
    prospectiveRows,
    '0'.repeat(64),
  );
  const rulesDirToCheck = params.rulesDir
    ? path.resolve(params.rulesDir)
    : path.resolve(resolvedDir, '../rules');
  const rulesChars =
    typeof params.rulesCharsOverride === 'number'
      ? params.rulesCharsOverride
      : fs.existsSync(rulesDirToCheck)
        ? measureRulesCharsForDir(rulesDirToCheck)
        : measureRulesCharsForDir(DEFAULT_RULES_DIR);
  const cap = params.maxRepoAlwaysOnChars ?? REPO_ALWAYS_ON_HARD_CAP;
  const projectedAlwaysOnTotal = rulesChars + prospectiveIndexText.length;

  if (projectedAlwaysOnTotal > cap) {
    return {
      ok: false,
      errors: [
        `Atomic pre-write budget gate rejected experience ingest: rules (${rulesChars}) + prospective INDEX.md (${prospectiveIndexText.length}) = ${projectedAlwaysOnTotal} > ${cap} char limit.`,
      ],
    };
  }

  fs.mkdirSync(domainDir, { recursive: true });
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
  const slugCheck = validateDomainSlugStrict(params.domainSlug);
  if (!slugCheck.ok) {
    throw new Error(slugCheck.error ?? `Unsafe domainSlug "${params.domainSlug}" rejected.`);
  }
  const cleanSlug = slugCheck.slug;
  const resolvedDir = path.resolve(params.experiencesDir ?? DEFAULT_EXPERIENCES_DIR);
  const domainDir = path.join(resolvedDir, cleanSlug);
  const expPath = path.join(domainDir, 'EXPERIENCE.md');

  assertPathContainedWithinRoot(resolvedDir, domainDir);
  assertPathContainedWithinRoot(resolvedDir, expPath);

  if (!fs.existsSync(expPath)) {
    const synced = syncExperienceIndex(resolvedDir);
    return {
      removed: false,
      fingerprint: synced.fingerprint,
      summary: getExperienceStoreSummary(resolvedDir),
    };
  }

  const existing = parseExperienceMarkdownFile(expPath, cleanSlug);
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
    // Only unlink the managed EXPERIENCE.md file; never recursively delete directory trees or unrelated files.
    fs.unlinkSync(expPath);
  } else {
    const remainingCues = Array.from(new Set(remaining.flatMap((e) => splitCues(e.cue))));
    fs.writeFileSync(
      expPath,
      serializeDomainExperienceFile({
        domainSlug: cleanSlug,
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
  const sourcesCount = params.workspace?.sources?.length ?? 0;
  const slicesCount = params.workspace?.slices?.length ?? 0;
  const isColdStart = sourcesCount === 0 && slicesCount === 0;

  if (isColdStart) {
    const summary = getExperienceStoreSummary(resolvedDir);
    return {
      isColdStart: true,
      storeValid: true,
      matchedDomains: [],
      entries: [],
      injectedPromptBlock: '',
      fingerprint: summary.fingerprint,
    };
  }

  // Hard prerequisite: validate live INDEX.md, card integrity, and fingerprint before injecting any prior
  const storeValidation = validateExperienceStore(resolvedDir);
  const summary = storeValidation.summary;
  if (!storeValidation.ok) {
    return {
      isColdStart: false,
      storeValid: false,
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
      storeValid: true,
      matchedDomains: [],
      entries: [],
      injectedPromptBlock: '',
      fingerprint: summary.fingerprint,
    };
  }

  const maxDomains = params.maxDomains ?? 2;
  const maxEntries = params.maxEntries ?? 3;
  const maxChars = params.maxChars ?? 1_800;

  // Match cues strictly against INDEX.md-registered whitelist rows
  const parsedIndex = parseIndexMarkdown(path.join(resolvedDir, 'INDEX.md'));
  const domainMatches: Array<{ domain: ExperienceIndexRecord; hits: number }> = [];
  for (const indexedDomain of parsedIndex.domains) {
    if (
      params.skillName &&
      indexedDomain.relatedSkills.length > 0 &&
      !indexedDomain.relatedSkills.includes(params.skillName)
    ) {
      continue;
    }
    const hits = indexedDomain.cues.filter((cue) => matchesCueLexically(querySurface, cue)).length;
    if (hits > 0) {
      domainMatches.push({ domain: indexedDomain, hits });
    }
  }

  domainMatches.sort((a, b) => b.hits - a.hits);
  const pickedDomains = domainMatches.slice(0, maxDomains);
  const selectedEntries: DomainExperienceEntry[] = [];

  for (const { domain } of pickedDomains) {
    const cards = summary.entriesByDomain[domain.domainSlug] ?? [];
    for (const card of cards) {
      const check = validateExperienceEntry(card);
      if (!check.ok) continue;
      // Also require at least one INDEX.md whitelisted cue to match the card's cue list
      const cardCues = splitCues(card.cue).map((c) => c.toLowerCase());
      const indexCueHit = domain.cues.some(
        (ic) => cardCues.includes(ic.toLowerCase()) && matchesCueLexically(querySurface, ic),
      );
      if (!indexCueHit && cards.length > 1) continue;
      if (selectedEntries.length >= maxEntries) break;
      selectedEntries.push(card);
    }
  }

  if (selectedEntries.length === 0) {
    return {
      isColdStart: false,
      storeValid: true,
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
      storeValid: true,
      matchedDomains: [],
      entries: [],
      injectedPromptBlock: '',
      fingerprint: summary.fingerprint,
    };
  }

  return {
    isColdStart: false,
    storeValid: true,
    matchedDomains: Array.from(new Set(selectedEntries.map((e) => e.domainSlug))),
    entries: selectedEntries.slice(0, cardLines.length),
    injectedPromptBlock: [...headerLines, ...cardLines].join('\n'),
    fingerprint: summary.fingerprint,
  };
}

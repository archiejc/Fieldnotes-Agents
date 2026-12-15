import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { StageId, StudioState } from '../../src/domain/apiTypes';
import { resolveDefaultRuntimeDataDir } from '../listenOptions';
import { resolvePackageAssetPath, resolvePackageRoot } from '../runtimePaths';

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

const ASAR_SEGMENT_PATH_RE = /\.asar(?:\.unpacked)?(?:[/\\]|$)/i;

function isExperienceDirWritable(dirPath: string): boolean {
  try {
    const resolved = path.resolve(dirPath);
    const dirStat = fs.lstatSync(resolved);
    if (!dirStat.isDirectory()) return false;
    fs.accessSync(resolved, fs.constants.W_OK);
    const indexPath = path.join(resolved, 'INDEX.md');
    try {
      const idxStat = fs.lstatSync(indexPath);
      if (idxStat.isFile()) {
        fs.accessSync(indexPath, fs.constants.W_OK);
      }
    } catch {
      // No INDEX.md yet; parent dir writability suffices
    }
    return true;
  } catch {
    return false;
  }
}

function seedWritableExperienceDir(seedDir: string, targetDir: string): void {
  const resolvedSeed = path.resolve(seedDir);
  const resolvedTarget = path.resolve(targetDir);
  if (resolvedSeed === resolvedTarget) return;

  fs.mkdirSync(resolvedTarget, { recursive: true, mode: 0o755 });
  try {
    fs.chmodSync(resolvedTarget, 0o755);
  } catch {
    // ignore if restricted
  }

  let seedExists = false;
  try {
    seedExists = fs.lstatSync(resolvedSeed).isDirectory();
  } catch {
    seedExists = false;
  }
  if (!seedExists) return;

  const copyRecursive = (srcDir: string, destDir: string) => {
    fs.mkdirSync(destDir, { recursive: true, mode: 0o755 });
    try {
      fs.chmodSync(destDir, 0o755);
    } catch {
      // ignore
    }
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const srcPath = path.join(srcDir, entry.name);
      const destPath = path.join(destDir, entry.name);
      if (entry.isDirectory()) {
        copyRecursive(srcPath, destPath);
      } else if (entry.isFile() && !fs.existsSync(destPath)) {
        // Read + write with explicit writable 0o644 permissions so 0o444 from read-only mounts never persists
        const bytes = fs.readFileSync(srcPath);
        fs.writeFileSync(destPath, bytes, { mode: 0o644 });
        try {
          fs.chmodSync(destPath, 0o644);
        } catch {
          // ignore
        }
      }
    }
  };

  copyRecursive(resolvedSeed, resolvedTarget);
}

export function resolveDefaultExperiencesDir(
  options: { seedIfNeeded?: boolean } = {},
): string {
  const explicitEnv = process.env.FIELDNOTES_EXPERIENCES_DIR?.trim();
  if (explicitEnv) {
    return path.resolve(explicitEnv);
  }

  const packageRoot = resolvePackageRoot(import.meta.url, process.env);
  const seedDir = path.resolve(resolvePackageAssetPath('.agents', 'experiences'));
  const isPackagedEnv =
    process.env.FIELDNOTES_DESKTOP_PACKAGED?.trim() === '1' ||
    ASAR_SEGMENT_PATH_RE.test(packageRoot) ||
    ASAR_SEGMENT_PATH_RE.test(seedDir);

  if (!isPackagedEnv && isExperienceDirWritable(seedDir)) {
    return seedDir;
  }

  const runtimeDataDir = resolveDefaultRuntimeDataDir(packageRoot, process.env);
  const writableDir = path.resolve(runtimeDataDir, 'experiences');
  if (options.seedIfNeeded && !fs.existsSync(path.join(writableDir, 'INDEX.md'))) {
    seedWritableExperienceDir(seedDir, writableDir);
  }
  return writableDir;
}

function resolveDefaultRulesDir(): string {
  return resolvePackageAssetPath('.agents', 'rules');
}
export const EXPERIENCE_INDEX_CHAR_CAP = 2_000;
export const CODEX_ALWAYS_ON_CHAR_CAP = 8_000;
export const CODEX_REPO_TARGET_CHAR_CAP = 6_800;
export const AGY_ALWAYS_ON_CHAR_CAP = 24_000;
export const ON_DEMAND_TURN_EXPERIENCE_CAP_CHARS = 1_800;
export const REPO_ALWAYS_ON_HARD_CAP = CODEX_ALWAYS_ON_CHAR_CAP;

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

const VERBATIM_QUOTE_RE =
  /(?:"[^"\n]{2,}"|\u201c[^\u201d\n]{2,}\u201d|\u300c[^\u300d\n]{2,}\u300d|\u300e[^\u300f\n]{2,}\u300f|\uff02[^\uff02\n]{2,}\uff02|(?:^|[^A-Za-z0-9])\u2018[^\u2019\n]{2,}\u2019(?=$|[^A-Za-z0-9])|(?:^|[^A-Za-z0-9])'[^'\n]{2,}'(?=$|[^A-Za-z0-9])|^\s*>)/m;

const ROMAN_NUMERAL_ONE_PREFIX_RE =
  /\b(?:section|phase|part|annex|appendix|tier|type|class|stage|level|table|figure|chapter|volume)\s+$/i;

const ORAL_TRANSCRIPT_MARKER_RE =
  /(?:\b(?:interviewee|respondent|resident|villager)\s+(?:said|stated|replied|explained|recalled|told)\b|\boral\s+transcript\s*:|(?:受访者|访谈对象|居民(?:反映)?)(?:原话|说|表示|提到)\s*[:：，,]?|(?:他|她)说\s*[:：，,]|访谈(?:原话|实录|逐字稿)\s*[:：]|^\s*(?:Speaker|Interviewee|Participant|Q|A|受访者|访谈员)\s*\d*\s*[:：])/im;

const UPPERCASE_US_PRONOUN_GOVERNOR_PREFIX_RE =
  /(?:^|[^A-Za-z0-9_-])(?:TELL|TOLD|GIVE|GAVE|LEFT|LEAVE|LET|LED|HELP|HELPED|SHOW|SHOWED|ASK|ASKED|SEND|SENT|BRING|BROUGHT|KEEP|KEPT|MADE|MAKE|ALLOW|ALLOWED|WARN|WARNED|FORCED|FORCE|WITH|WITHOUT|FOR|FROM|TO|NEAR|AROUND|BEFORE|AFTER|BETWEEN|AMONG)\s+$/;

function isAllCapsProseContext(sample: string): boolean {
  const asciiLetters = sample.match(/[A-Za-z]/g);
  if (!asciiLetters || asciiLetters.length < 6) return false;
  const upperLetters = sample.match(/[A-Z]/g) ?? [];
  return upperLetters.length / asciiLetters.length >= 0.7;
}

function hasFirstPersonPronoun(text: string): boolean {
  if (/[我咱]/.test(text)) return true;
  if (
    /(?<![A-Za-z0-9_-])(?:me|my|mine|myself|we|our|ours|ourselves)(?![A-Za-z0-9_-])/i.test(
      text,
    )
  ) {
    return true;
  }
  if (/(?<![A-Za-z0-9_-])(?:us|Us|uS)(?![A-Za-z0-9_-])/.test(text)) {
    return true;
  }
  const wholeTextAllCaps = isAllCapsProseContext(text);
  for (const match of text.matchAll(/(?<![A-Za-z0-9_-])US(?![A-Za-z0-9_-])/g)) {
    if (wholeTextAllCaps) return true;
    const idx = match.index ?? 0;
    const lineStart = idx === 0 ? 0 : text.lastIndexOf('\n', idx - 1) + 1;
    const nextNewline = text.indexOf('\n', idx);
    const localLine = text.slice(lineStart, nextNewline === -1 ? text.length : nextNewline);
    if (isAllCapsProseContext(localLine)) return true;
    const prefix = text.slice(Math.max(0, idx - 64), idx);
    if (UPPERCASE_US_PRONOUN_GOVERNOR_PREFIX_RE.test(prefix)) {
      return true;
    }
  }
  if (/(?<![A-Za-z0-9_-])i['\u2019](?:m|ve|d|ll)(?![A-Za-z0-9_-])/i.test(text)) {
    return true;
  }
  for (const match of text.matchAll(/(?<![A-Za-z0-9_-])I(?![A-Za-z0-9_-])/g)) {
    const idx = match.index ?? 0;
    const prefix = text.slice(Math.max(0, idx - 24), idx);
    if (!ROMAN_NUMERAL_ONE_PREFIX_RE.test(prefix)) {
      return true;
    }
  }
  return false;
}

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
  /\b(?:eliminated|prevented|reduced|decreased|dropped|resolved|avoided|preserved|retained|matched|distinct|separated|isolated|grounded|improved|zero\s+dangling|zero\s+false)\b|消除|避免|防止|降低|保留|匹配|区分|隔离|零悬空|提升|提高|改善/i;

const NEGATIVE_OR_NO_GAIN_EVIDENCE_RE =
  /\b(?:never\s+improv(?:ed|es|ing)|did\s+not\s+improv(?:e|ed)|didn['\u2019]?t\s+improv(?:e|ed)|does\s+not\s+improve|doesn['\u2019]?t\s+improve|no\s+improvement|zero\s+improvement|without\s+improv(?:ing|ement)|failed\s+to\s+improve|not\s+improved|caused\s+more\s+errors|more\s+errors|increased\s+errors|higher\s+error|worse\s+than|regressed|degraded|hurt\s+(?:the\s+|overall\s+)?(?:result|accuracy|performance|precision|recall|outcome|output|quality)|harmed|backfired|counterproductive)\b|未改善|没有改善|并未改善|未能改善|未提升|没有提升|并未提升|无改善|无提升|无增益|没有增益|错误更多|更多错误|增加了错误|退化|恶化|更差|变差|负向|受损/i;

const EVIDENCE_CLAUSE_SPLIT_RE =
  /(?:(?<!\d)\.(?!\d)|(?<=\d)\.(?=\s|$)|[,;!?，。；！？\n])+|\s+\b(?:and|while|whilst|whereas|vs\.?|versus)\b\s+|(?:并且|同时|而且)/i;

const NEGATED_GAIN_OR_REDUCTION_RE =
  /\b(?:not|never|hardly|barely|scarcely|failed\s+to|fails\s+to|did\s+not|didn['\u2019]?t|does\s+not|doesn['\u2019]?t|was\s+not|wasn['\u2019]?t|were\s+not|weren['\u2019]?t|is\s+not|isn['\u2019]?t|are\s+not|aren['\u2019]?t|has\s+not|hasn['\u2019]?t|have\s+not|haven['\u2019]?t|had\s+not|hadn['\u2019]?t|cannot|can['\u2019]?t|could\s+not|couldn['\u2019]?t)\s+(?:(?:ever|significantly|materially|meaningfully|actually|effectively|at\s+all)\s+)*(?:improv(?:e|ed|es|ing)|reduc(?:e|ed|es|ing)|decreas(?:e|ed|es|ing)|lower(?:ed|s|ing)?|drop(?:ped|s|ping)?|eliminat(?:e|ed|es|ing)|prevent(?:ed|s|ing)?|avoid(?:ed|s|ing)?|resolv(?:e|ed|es|ing)|mitigat(?:e|ed|es|ing)|preserv(?:e|ed|es|ing)|retain(?:ed|s|ing)?|gain(?:ed|s|ing)?)\b|\bwithout\s+(?:(?:any|ever|significant|measurable)\s+)*(?:improv(?:ing|ement)|reduc(?:ing|tion)|decreas(?:ing|e)|lower(?:ing)?|eliminat(?:ing|ion)|prevent(?:ing|ion)|avoid(?:ing|ance)|resolv(?:ing|ution)|gain(?:s|ing)?)\b|(?:未(?:能|曾)?|并未|没有|没能|毫不|丝毫未|无法|不能)\s*(?:能\s*|有\s*|显著\s*|明显\s*|有效\s*)?(?:减少|降低|下降|消除|避免|防止|改善|提升|提高|改进|增强|缓解|解决|收敛)|无(?:明显|显著|实质)?(?:改善|提升|提高|减少|降低|下降|增益|改进)/i;

const SCORE_WORD = 'sco' + 're';
const POS_QUALITY_METRIC_EN_SRC = `(?:accuracy|precision|recall|f1(?:[-\\s]?${SCORE_WORD})?|hit\\s+rate|pass\\s+rate|success\\s+rate|coverage|completeness|consistency|grounding(?:\\s+(?:quality|accuracy|rate|fidelity|${SCORE_WORD}))?|fidelity|reliability|validity|correctness|${SCORE_WORD}|quality)`;
const POS_QUALITY_METRIC_ZH_SRC = `(?:准确率|精确率|精准度|召回率|命中率|覆盖率|完整度|完整性|通过率|成功率|一致性|保真度|可靠性|有效性|正确率|质量|得分)`;
const POS_QUALITY_METRIC_RE = new RegExp(
  `\\b${POS_QUALITY_METRIC_EN_SRC}\\b(?!\\s+(?:errors?|failures?|bugs?|defects?|leaks?|hallucinations?|omissions?|gaps?|mismatches?|regressions?|issues?|drift|loss|violations?|conflicts?)\\b)|${POS_QUALITY_METRIC_ZH_SRC}(?!(?:错误|缺陷|漏洞|缺口|盲区|偏差|冲突|问题|损失))`,
  'i',
);

const NEG_DEFECT_METRIC_EN_SRC = `(?:errors?|failures?|bugs?|defects?|leaks?|leakage|hallucinations?|omissions?|dangling(?:\\s+(?:refs?|references?|citations?|edges?|links?|errors?))?|mismatches?|latency|crashes?|regressions?|timeouts?|false\\s+(?:merges?|positives?|negatives?)|invalid\\s+outputs?)`;
const NEG_DEFECT_METRIC_ZH_SRC = `(?:错误|失败|故障|漏洞|缺陷|泄漏|幻觉|遗漏|悬空(?:引用|边|节点)?|误合并|延迟|耗时|崩溃|退化|超时)`;
const NEG_DEFECT_METRIC_RE = new RegExp(
  `\\b${NEG_DEFECT_METRIC_EN_SRC}\\b(?!\\s+(?:detection|prevention|catching|isolation|recovery|handling)\\b)|${NEG_DEFECT_METRIC_ZH_SRC}(?!(?:检测|拦截|识别|防范|恢复|处理|捕获))`,
  'i',
);

const NEG_DIRECTION_VERB_EN_SRC = `(?:reduc(?:ed|es|ing)|decreas(?:ed|es|ing)|lower(?:ed|s|ing)|\\blower\\b(?!-)|drop(?:ped|s|ping)|fell|fall(?:s|ing)?|declin(?:ed|es|ing)|degrad(?:ed|es|ing)|worsen(?:ed|s|ing)|hurt(?:s|ing)?|harm(?:ed|s|ing))`;
const NEG_DIRECTION_VERB_ZH_SRC = `(?:降低|下降|减少|削弱|损害|下跌|跌落|下滑|缩水)`;
const NEG_DIRECTION_VERB_RE = new RegExp(
  `\\b${NEG_DIRECTION_VERB_EN_SRC}\\b|${NEG_DIRECTION_VERB_ZH_SRC}`,
  'i',
);

const POS_DIRECTION_VERB_EN_SRC = `(?:increas(?:ed|es|ing)|rais(?:ed|es|ing)|higher|more|elevat(?:ed|es|ing)|amplif(?:ied|ies|ying)|doubl(?:ed|es|ing)|spik(?:ed|es|ing)|grew|ris(?:en|ing)|rose)`;
const POS_DIRECTION_VERB_ZH_SRC = `(?:增加|升高|上升|扩大|加剧|更多|翻倍|激增|变多|更高)`;
const POS_DIRECTION_VERB_RE = new RegExp(
  `\\b${POS_DIRECTION_VERB_EN_SRC}\\b|${POS_DIRECTION_VERB_ZH_SRC}`,
  'i',
);

const DIRECT_NEG_ON_POS_PAIR_RE = new RegExp(
  `\\b${NEG_DIRECTION_VERB_EN_SRC}\\b(?:\\s+\\w+){0,3}\\s+${POS_QUALITY_METRIC_EN_SRC}\\b|\\b${POS_QUALITY_METRIC_EN_SRC}\\b(?:\\s+\\w+){0,3}\\s+${NEG_DIRECTION_VERB_EN_SRC}\\b|${NEG_DIRECTION_VERB_ZH_SRC}[^\\n，,。！？]{0,10}${POS_QUALITY_METRIC_ZH_SRC}|${POS_QUALITY_METRIC_ZH_SRC}[^\\n，,。！？]{0,10}${NEG_DIRECTION_VERB_ZH_SRC}`,
  'i',
);

const DIRECT_POS_ON_NEG_PAIR_RE = new RegExp(
  `\\b${POS_DIRECTION_VERB_EN_SRC}\\b(?:\\s+\\w+){0,3}\\s+${NEG_DEFECT_METRIC_EN_SRC}\\b|\\b${NEG_DEFECT_METRIC_EN_SRC}\\b(?:\\s+\\w+){0,3}\\s+${POS_DIRECTION_VERB_EN_SRC}\\b|${POS_DIRECTION_VERB_ZH_SRC}[^\\n，,。！？]{0,10}${NEG_DEFECT_METRIC_ZH_SRC}|${NEG_DEFECT_METRIC_ZH_SRC}[^\\n，,。！？]{0,10}${POS_DIRECTION_VERB_ZH_SRC}`,
  'i',
);

const EN_FROM_TO_NUMERIC_RE =
  /\bfrom\s+(-?\d+(?:\.\d+)?)\s*%?\s+to\s+(-?\d+(?:\.\d+)?)\s*%?/gi;
const ZH_FROM_TO_NUMERIC_RE =
  /从\s*(-?\d+(?:\.\d+)?)\s*%?\s*(?:到|至|降至|降到|升至|升到|跌至|跌到|涨至|涨到|变为|变成|提高到|提高至|提升到|提升至|上升到|上升至|增长到|增长至|改善到|改善至|下降到|下降至|降低到|降低至|减少到|减少至|增加到|增加至)\s*(-?\d+(?:\.\d+)?)\s*%?/g;

export function evaluateContrastiveEvidencePolarity(evidence: string): {
  ok: boolean;
  reason?: string;
} {
  const clauses = evidence
    .split(EVIDENCE_CLAUSE_SPLIT_RE)
    .map((c) => c.trim())
    .filter(Boolean);

  for (const clause of clauses) {
    if (NEGATED_GAIN_OR_REDUCTION_RE.test(clause)) {
      return {
        ok: false,
        reason:
          'Experience "evidence" rejected: negated improvement or defect-reduction clause detected.',
      };
    }

    const hasPosMetric = POS_QUALITY_METRIC_RE.test(clause);
    const hasNegMetric = NEG_DEFECT_METRIC_RE.test(clause);
    const hasNegVerb = NEG_DIRECTION_VERB_RE.test(clause);
    const hasPosVerb = POS_DIRECTION_VERB_RE.test(clause);

    if ((hasNegVerb && hasPosMetric && !hasNegMetric) || DIRECT_NEG_ON_POS_PAIR_RE.test(clause)) {
      return {
        ok: false,
        reason:
          'Experience "evidence" rejected: negative directional verb paired with positive quality metric.',
      };
    }

    if ((hasPosVerb && hasNegMetric && !hasPosMetric) || DIRECT_POS_ON_NEG_PAIR_RE.test(clause)) {
      return {
        ok: false,
        reason:
          'Experience "evidence" rejected: positive/increasing directional verb paired with defect/error metric.',
      };
    }

    const numericMatches: Array<[number, number]> = [];
    EN_FROM_TO_NUMERIC_RE.lastIndex = 0;
    for (const m of clause.matchAll(EN_FROM_TO_NUMERIC_RE)) {
      const x = Number.parseFloat(m[1] ?? '');
      const y = Number.parseFloat(m[2] ?? '');
      if (Number.isFinite(x) && Number.isFinite(y)) {
        numericMatches.push([x, y]);
      }
    }
    ZH_FROM_TO_NUMERIC_RE.lastIndex = 0;
    for (const m of clause.matchAll(ZH_FROM_TO_NUMERIC_RE)) {
      const x = Number.parseFloat(m[1] ?? '');
      const y = Number.parseFloat(m[2] ?? '');
      if (Number.isFinite(x) && Number.isFinite(y)) {
        numericMatches.push([x, y]);
      }
    }

    for (const [x, y] of numericMatches) {
      if (hasPosMetric && !hasNegMetric && y <= x) {
        return {
          ok: false,
          reason: `Experience "evidence" rejected: positive metric did not increase (${x} -> ${y}).`,
        };
      }
      if (hasNegMetric && !hasPosMetric && y >= x) {
        return {
          ok: false,
          reason: `Experience "evidence" rejected: defect metric did not decrease (${x} -> ${y}).`,
        };
      }
    }
  }

  return { ok: true };
}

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

function lstatOrNull(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }
    throw err;
  }
}

function assertNoSymlinkOnStoreRootOrAgents(experiencesDir: string): string | null {
  const resolvedRoot = path.resolve(experiencesDir);
  const parentDir = path.dirname(resolvedRoot);
  if (path.basename(parentDir) === '.agents') {
    const parentStat = lstatOrNull(parentDir);
    if (parentStat?.isSymbolicLink()) {
      return `Symlink .agents directory rejected in experience store: ${parentDir}`;
    }
  }
  const rootStat = lstatOrNull(resolvedRoot);
  if (rootStat?.isSymbolicLink()) {
    return `Experience store root cannot be a symlink: ${resolvedRoot}`;
  }
  return null;
}

function inspectExperienceStoreSymlinkAndBounds(experiencesDir: string): string[] {
  const violations: string[] = [];
  const rootViolation = assertNoSymlinkOnStoreRootOrAgents(experiencesDir);
  if (rootViolation) {
    violations.push(rootViolation);
    return violations;
  }

  const resolvedRoot = path.resolve(experiencesDir);
  const rootStat = lstatOrNull(resolvedRoot);
  if (!rootStat) {
    return violations;
  }
  if (!rootStat.isDirectory()) {
    violations.push(`Experience store root is not a directory: ${resolvedRoot}`);
    return violations;
  }

  const rootReal = fs.realpathSync(resolvedRoot);
  const walk = (dirPath: string): void => {
    const names = fs.readdirSync(dirPath).sort();
    for (const name of names) {
      const fullPath = path.join(dirPath, name);
      const stat = lstatOrNull(fullPath);
      if (!stat) continue;
      if (stat.isSymbolicLink()) {
        violations.push(`Symlink entry rejected in experience store: ${fullPath}`);
        continue;
      }
      const realEntry = fs.realpathSync(fullPath);
      if (realEntry !== rootReal && !realEntry.startsWith(rootReal + path.sep)) {
        violations.push(`Resolved experience path escapes store root: ${fullPath}`);
        continue;
      }
      if (stat.isDirectory()) {
        walk(fullPath);
      }
    }
  };
  walk(resolvedRoot);
  return violations;
}

function assertCleanExperienceStorePaths(experiencesDir: string): void {
  const violations = inspectExperienceStoreSymlinkAndBounds(experiencesDir);
  if (violations.length > 0) {
    throw new Error(violations[0]);
  }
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

  const rootViolation = assertNoSymlinkOnStoreRootOrAgents(resolvedRoot);
  if (rootViolation) {
    throw new Error(rootViolation);
  }
  const rootStat = lstatOrNull(resolvedRoot);
  if (!rootStat) {
    return;
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`Experience store root is not a directory: ${resolvedRoot}`);
  }
  const rootReal = fs.realpathSync(resolvedRoot);
  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = resolvedRoot;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    const stat = lstatOrNull(cursor);
    if (!stat) {
      continue;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Symlink entry rejected in experience store: ${cursor}`);
    }
    const realCursor = fs.realpathSync(cursor);
    if (realCursor !== rootReal && !realCursor.startsWith(rootReal + path.sep)) {
      throw new Error(`Resolved experience path escapes store root: ${cursor}`);
    }
  }
}

function checkSharedSafetyRules(
  text: string,
  fieldLabel: string,
  errors: string[],
  options?: { skipFirstPerson?: boolean },
): void {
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
  if (VERBATIM_QUOTE_RE.test(text)) {
    errors.push(
      `Experience ${fieldLabel} rejected: verbatim quotes or blockquote excerpts are prohibited.`,
    );
  }
  const skipFirstPersonForIdOnly =
    options?.skipFirstPerson === true ||
    fieldLabel === 'id' ||
    fieldLabel === 'domainSlug' ||
    fieldLabel === 'relatedSkills';
  if ((!skipFirstPersonForIdOnly && hasFirstPersonPronoun(text)) || ORAL_TRANSCRIPT_MARKER_RE.test(text)) {
    errors.push(
      `Experience ${fieldLabel} rejected: first-person pronouns or raw oral interview transcript text are prohibited.`,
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

const ALLOWED_EXPERIENCE_ENTRY_KEYS = new Set([
  'id',
  'domainSlug',
  'domainTitle',
  'cue',
  'lesson',
  'evidence',
  'attribution',
  'relatedSkills',
  'verdict',
  'status',
  'decision',
  'attributionVerdict',
  'changedFactors',
]);

export function validateExperienceEntry(
  entry: Partial<DomainExperienceEntry> & {
    cue?: unknown;
    lesson?: unknown;
    evidence?: unknown;
    attribution?: unknown;
  },
): ExperienceValidationResult {
  const errors: string[] = [];

  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return {
      ok: false,
      errors: ['Experience entry rejected: expected plain object payload.'],
    };
  }

  for (const [propKey, propVal] of Object.entries(entry as Record<string, unknown>)) {
    if (!ALLOWED_EXPERIENCE_ENTRY_KEYS.has(propKey) && propVal !== undefined) {
      errors.push(
        `Experience entry rejected: unsupported field "${propKey}" is outside the strict schema whitelist.`,
      );
    }
  }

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
  } else if (NEGATIVE_OR_NO_GAIN_EVIDENCE_RE.test(evidence)) {
    errors.push(
      'Experience "evidence" rejected: negative or non-improving contrastive outcomes cannot be stored as a winning experience.',
    );
  } else {
    const polarityCheck = evaluateContrastiveEvidencePolarity(evidence);
    if (!polarityCheck.ok) {
      errors.push(
        polarityCheck.reason ??
          'Experience "evidence" rejected: contrastive metric direction or polarity indicates non-improving outcome.',
      );
    } else if (
      !HAS_CONTRAST_COMPARISON_RE.test(evidence) ||
      !HAS_VERIFIABLE_OUTCOME_RE.test(evidence)
    ) {
      errors.push(
        'Experience "evidence" rejected: must contain structured baseline-vs-improved comparison plus verifiable outcome.',
      );
    }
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
      /\b(?:confounded|no_entry|harmful|negative|regression|rejected|unsafe|failed|keep_base|inconclusive)\b/i.test(
        rawStr,
      ) ||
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

  const textFields = [
    entryId,
    typeof entry.domainSlug === 'string' ? entry.domainSlug : '',
    domainTitle,
    cue,
    lesson,
    evidence,
  ].join('\n');
  if (/\bconfounded\b|\bno_entry\b|混杂归因|无干净对照/i.test(textFields)) {
    errors.push(
      'Experience content rejected: confounded or NO_ENTRY attribution markers must never enter EXPERIENCE.md.',
    );
  }

  if (entryId) {
    checkSharedSafetyRules(entryId, 'id', errors);
  }
  if (typeof entry.domainSlug === 'string' && entry.domainSlug) {
    checkSharedSafetyRules(entry.domainSlug, 'domainSlug', errors);
  }
  const bodyFields = [domainTitle, cue, lesson, evidence].join('\n');
  checkSharedSafetyRules(bodyFields, 'fields', errors);

  return {
    ok: errors.length === 0,
    errors,
  };
}

function parseExperienceMarkdownContent(
  rawInput: string,
  expectedSlug: string,
): {
  domainSlug: string;
  headerDomainSlug: string | null;
  title: string;
  relatedSkills: string[];
  cues: string[];
  entries: DomainExperienceEntry[];
  unknownFields: string[];
} {
  const raw = normalizeEol(rawInput);
  let headerDomainSlug: string | null = null;
  let title = expectedSlug;
  const relatedSkills: string[] = [];
  const topCues: string[] = [];
  const unknownFields: string[] = [];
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
      if (!kv) {
        unknownFields.push(`Malformed frontmatter line: "${trimmed}"`);
        continue;
      }
      const [, key, valRaw] = kv;
      const val = (valRaw ?? '').trim().replace(/^["']|["']$/g, '');
      if (key === 'domain' && val) headerDomainSlug = val;
      else if (key === 'title' && val) title = val;
      else if (key === 'relatedSkills' && !val) activeList = 'relatedSkills';
      else if (key === 'cues' && !val) activeList = 'cues';
      else {
        unknownFields.push(`Unsupported frontmatter key "${key}" in EXPERIENCE.md`);
      }
    }
  }

  const domainSlug = headerDomainSlug ?? expectedSlug;
  const entries: DomainExperienceEntry[] = [];
  const cardParts = body.split(/^##\s+Card:\s*/m);
  const preamble = cardParts[0] ?? '';
  for (const preLine of preamble.split('\n')) {
    const t = preLine.trim();
    if (!t || /^#\s+\S/.test(t) || /^<!--[\s\S]*?-->$/.test(t)) continue;
    unknownFields.push(`Unexpected unparsed line before cards: "${t.slice(0, 64)}"`);
  }

  const cardBlocks = cardParts.slice(1);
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
      const trimmedLine = line.trim();
      if (!trimmedLine || /^<!--[\s\S]*?-->$/.test(trimmedLine)) continue;
      const fieldMatch = /^\s*-\s*\*\*([a-zA-Z0-9_-]+)\*\*\s*:\s*(.*)$/.exec(line);
      if (!fieldMatch) {
        unknownFields.push(
          `Unexpected unparsed line inside card "${cardId}": "${trimmedLine.slice(0, 64)}"`,
        );
        continue;
      }
      const fieldKey = fieldMatch[1]!.toLowerCase();
      const fieldVal = fieldMatch[2]!.trim();
      if (fieldKey === 'cue') cue = fieldVal;
      else if (fieldKey === 'attribution') attribution = fieldVal;
      else if (fieldKey === 'lesson') lesson = fieldVal;
      else if (fieldKey === 'evidence') evidence = fieldVal;
      else if (fieldKey === 'skills' || fieldKey === 'relatedskills') {
        cardSkills = fieldVal
          .split(/[,，]+/)
          .map((s) => s.trim())
          .filter(Boolean);
      } else {
        unknownFields.push(
          `Unsupported card field "${fieldMatch[1]}" inside card "${cardId}"`,
        );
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
    unknownFields,
  };
}

function parseExperienceMarkdownFile(
  filePath: string,
  expectedSlug: string,
): ReturnType<typeof parseExperienceMarkdownContent> {
  return parseExperienceMarkdownContent(fs.readFileSync(filePath, 'utf8'), expectedSlug);
}

interface ParsedExperienceIndexRow extends ExperienceIndexRecord {
  rawTitle: string;
  rawCues: string;
  rawSkills: string;
  rawCardChars: string;
  hasCardChars: boolean;
  unknownSegments: string[];
}

function parseIndexMarkdownContent(rawInput: string): {
  recordedFingerprint: string | null;
  recordedAlwaysOnChars: number | null;
  alwaysOnIndexChars: number;
  rawContent: string;
  nonRowLines: string[];
  domains: ParsedExperienceIndexRow[];
} {
  const raw = normalizeEol(rawInput);
  let recordedFingerprint: string | null = null;
  let recordedAlwaysOnChars: number | null = null;
  let body = raw;
  const nonRowLines: string[] = [];

  const fmMatch = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/.exec(raw);
  if (fmMatch) {
    body = fmMatch[2] ?? '';
    nonRowLines.push('---', ...fmMatch[1]!.split('\n'), '---');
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

  const domains: ParsedExperienceIndexRow[] = [];
  for (const line of body.split('\n')) {
    const rowMatch = /^-\s*\*\*([^\s*]+)\*\*\s*\|\s*(.+)$/.exec(line.trim());
    if (!rowMatch) {
      nonRowLines.push(line);
      continue;
    }
    const domainSlug = rowMatch[1]!.trim();
    const parts = rowMatch[2]!.split('|').map((p) => p.trim());
    let title = domainSlug;
    let cues: string[] = [];
    let relatedSkills: string[] = [];
    let cardChars = 0;
    let rawTitle = '';
    let rawCues = '';
    let rawSkills = '';
    let rawCardChars = '';
    let hasCardChars = false;
    const unknownSegments: string[] = [];
    const seenKeys = new Set<string>();

    for (const part of parts) {
      const sepIdx = part.indexOf(':');
      if (sepIdx < 0) {
        unknownSegments.push(part);
        continue;
      }
      const k = part.slice(0, sepIdx).trim().toLowerCase();
      const v = part.slice(sepIdx + 1).trim();
      if (
        (k === 'title' || k === 'cues' || k === 'skills' || k === 'cardchars') &&
        !seenKeys.has(k)
      ) {
        seenKeys.add(k);
        if (k === 'title') {
          rawTitle = v;
          title = v;
        } else if (k === 'cues') {
          rawCues = v;
          cues = splitCues(v);
        } else if (k === 'skills') {
          rawSkills = v;
          relatedSkills = v
            .split(/[,，]+/)
            .map((s) => s.trim())
            .filter(Boolean);
        } else if (k === 'cardchars') {
          rawCardChars = v;
          hasCardChars = true;
          const parsed = Number.parseInt(v, 10);
          if (Number.isFinite(parsed) && parsed >= 0) cardChars = parsed;
        }
      } else {
        unknownSegments.push(part);
      }
    }

    domains.push({
      domainSlug,
      title,
      cues,
      relatedSkills,
      cardChars,
      rawTitle,
      rawCues,
      rawSkills,
      rawCardChars,
      hasCardChars,
      unknownSegments,
    });
  }

  return {
    recordedFingerprint,
    recordedAlwaysOnChars,
    alwaysOnIndexChars: raw.length,
    rawContent: raw,
    nonRowLines,
    domains,
  };
}

function parseIndexMarkdown(indexPath: string): ReturnType<typeof parseIndexMarkdownContent> {
  if (!fs.existsSync(indexPath)) {
    return {
      recordedFingerprint: null,
      recordedAlwaysOnChars: null,
      alwaysOnIndexChars: 0,
      rawContent: '',
      nonRowLines: [],
      domains: [],
    };
  }
  return parseIndexMarkdownContent(fs.readFileSync(indexPath, 'utf8'));
}

function validateIndexMarkdownContent(
  indexRaw: string,
  parsedIndex: ReturnType<typeof parseIndexMarkdownContent>,
  errors: string[],
): void {
  checkSharedSafetyRules(indexRaw, 'INDEX.md', errors, { skipFirstPerson: true });
  if (parsedIndex.nonRowLines.length > 0) {
    checkSharedSafetyRules(parsedIndex.nonRowLines.join('\n'), 'INDEX.md', errors);
  }

  const seenSlugs = new Set<string>();
  for (const row of parsedIndex.domains) {
    if (seenSlugs.has(row.domainSlug)) {
      errors.push(`INDEX.md contains duplicate row for domainSlug "${row.domainSlug}".`);
    }
    seenSlugs.add(row.domainSlug);

    checkSharedSafetyRules(row.domainSlug, 'domainSlug', errors);
    const slugCheck = validateDomainSlugStrict(row.domainSlug);
    if (!slugCheck.ok && slugCheck.error) {
      errors.push(`INDEX.md row slug invalid: ${slugCheck.error}`);
    }

    checkSharedSafetyRules(row.rawSkills, 'relatedSkills', errors);
    if (
      row.rawSkills.length > 0 &&
      (row.relatedSkills.length === 0 ||
        row.rawSkills.split(/[,，]/).some((token) => !token.trim()))
    ) {
      errors.push(
        `INDEX.md row "${row.domainSlug}" contains malformed skills segment "${row.rawSkills}".`,
      );
    }
    for (const skill of row.relatedSkills) {
      if (!SAFE_SKILL_IDENTIFIER_RE.test(skill) || skill.length > MAX_SKILL_IDENTIFIER_CHARS) {
        errors.push(`INDEX.md row "${row.domainSlug}" contains invalid skill "${skill}".`);
      }
      checkSharedSafetyRules(skill, 'relatedSkills', errors);
    }

    checkSharedSafetyRules(row.rawTitle, 'INDEX.md', errors);
    checkSharedSafetyRules(row.rawCues, 'INDEX.md', errors);

    if (!row.hasCardChars || !/^\d+$/.test(row.rawCardChars)) {
      if (row.rawCardChars) {
        checkSharedSafetyRules(row.rawCardChars, 'INDEX.md', errors);
      }
      errors.push(
        `INDEX.md row "${row.domainSlug}" has invalid cardChars "${row.rawCardChars}".`,
      );
    }

    for (const seg of row.unknownSegments) {
      checkSharedSafetyRules(seg, 'INDEX.md', errors);
      errors.push(
        `INDEX.md row "${row.domainSlug}" contains unsupported segment "${seg}".`,
      );
    }
  }
}

function listRelativeEntriesSorted(resolvedDir: string): Array<{
  relPosix: string;
  fullPath: string;
  isDirectory: boolean;
}> {
  const result: Array<{ relPosix: string; fullPath: string; isDirectory: boolean }> = [];
  if (!lstatOrNull(resolvedDir)) {
    return result;
  }
  const walk = (dirPath: string): void => {
    const names = fs.readdirSync(dirPath).sort();
    for (const name of names) {
      const fullPath = path.join(dirPath, name);
      const stat = lstatOrNull(fullPath);
      if (!stat) continue;
      const relPosix = path.relative(resolvedDir, fullPath).split(path.sep).join('/');
      result.push({ relPosix, fullPath, isDirectory: stat.isDirectory() });
      if (stat.isDirectory()) {
        walk(fullPath);
      }
    }
  };
  walk(resolvedDir);
  result.sort((a, b) => (a.relPosix < b.relPosix ? -1 : a.relPosix > b.relPosix ? 1 : 0));
  return result;
}

function computeLiveDiskCacheKey(resolvedDir: string): string {
  assertCleanExperienceStorePaths(resolvedDir);
  if (!lstatOrNull(resolvedDir)) {
    return 'missing-experiences-dir';
  }
  const hash = crypto.createHash('sha256');
  for (const entry of listRelativeEntriesSorted(resolvedDir)) {
    const lst = fs.lstatSync(entry.fullPath);
    if (entry.isDirectory) {
      hash.update(`DIR\0${entry.relPosix}\0${lst.mtimeMs}\n`);
    } else {
      const raw = fs.readFileSync(entry.fullPath);
      hash.update(`FILE\0${entry.relPosix}\0${lst.size}\0${lst.mtimeMs}\0`);
      hash.update(raw);
      hash.update('\n');
    }
  }
  return hash.digest('hex');
}

export function computeExperienceStoreFingerprint(
  experiencesDir?: string,
): string {
  const resolvedDir = path.resolve(
    experiencesDir ?? resolveDefaultExperiencesDir({ seedIfNeeded: true }),
  );
  assertCleanExperienceStorePaths(resolvedDir);
  if (!lstatOrNull(resolvedDir)) {
    return crypto.createHash('sha256').update('missing-experiences-dir').digest('hex');
  }

  const hash = crypto.createHash('sha256');
  const indexPath = path.join(resolvedDir, 'INDEX.md');
  if (lstatOrNull(indexPath)?.isFile()) {
    const rawIndex = normalizeEol(fs.readFileSync(indexPath, 'utf8'))
      .replace(/^storeFingerprint\s*:.*$/gm, 'storeFingerprint: __SELF__')
      .replace(/^alwaysOnChars\s*:.*$/gm, 'alwaysOnChars: __SELF__');
    hash.update(`INDEX.md\0${rawIndex}\n`);
  }

  const allEntries = listRelativeEntriesSorted(resolvedDir);
  const rootEntries = fs.readdirSync(resolvedDir, { withFileTypes: true });
  const subdirs = rootEntries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();

  const knownRelativePaths = new Set<string>(['INDEX.md']);
  for (const slug of subdirs) {
    knownRelativePaths.add(slug);
    const expRel = `${slug}/EXPERIENCE.md`;
    const expPath = path.join(resolvedDir, slug, 'EXPERIENCE.md');
    if (lstatOrNull(expPath)?.isFile()) {
      knownRelativePaths.add(expRel);
      const content = normalizeEol(fs.readFileSync(expPath, 'utf8'));
      hash.update(`${expRel}\0${content}\n`);
    }
  }

  // Include ANY extra/unregistered files or nested directories (e.g. extra.md) so tampering invalidates fingerprint
  for (const entry of allEntries) {
    if (knownRelativePaths.has(entry.relPosix)) continue;
    if (entry.isDirectory) {
      hash.update(`EXTRA_DIR\0${entry.relPosix}\n`);
    } else {
      const content = fs.readFileSync(entry.fullPath);
      hash.update(`EXTRA_FILE\0${entry.relPosix}\0`);
      hash.update(content);
      hash.update('\n');
    }
  }

  return hash.digest('hex');
}

function buildExperienceStoreSummary(experiencesDir: string): ExperienceStoreSummary {
  const resolvedDir = path.resolve(experiencesDir);
  assertCleanExperienceStorePaths(resolvedDir);
  const fingerprint = computeExperienceStoreFingerprint(resolvedDir);
  const indexPath = path.join(resolvedDir, 'INDEX.md');
  const parsedIndex = parseIndexMarkdown(indexPath);

  const entriesByDomain: Record<string, DomainExperienceEntry[]> = {};
  const computedDomains: ExperienceIndexRecord[] = [];
  const indexBySlug = new Map(parsedIndex.domains.map((d) => [d.domainSlug, d]));

  if (lstatOrNull(resolvedDir)?.isDirectory()) {
    const subdirs = fs
      .readdirSync(resolvedDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();

    for (const slug of subdirs) {
      const expPath = path.join(resolvedDir, slug, 'EXPERIENCE.md');
      if (!lstatOrNull(expPath)?.isFile()) continue;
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
  experiencesDir?: string,
): ExperienceStoreSummary {
  const resolvedDir = path.resolve(
    experiencesDir ?? resolveDefaultExperiencesDir({ seedIfNeeded: true }),
  );
  assertCleanExperienceStorePaths(resolvedDir);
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
  experiencesDir?: string,
): ExperienceStoreValidationResult {
  const resolvedDir = path.resolve(
    experiencesDir ?? resolveDefaultExperiencesDir({ seedIfNeeded: true }),
  );
  const emptySummary: ExperienceStoreSummary = {
    experiencesDir: resolvedDir,
    fingerprint: '',
    recordedFingerprint: null,
    recordedAlwaysOnChars: null,
    alwaysOnIndexChars: 0,
    domains: [],
    entriesByDomain: {},
  };

  // Security gate FIRST: reject any symlink (including broken links) or root escape BEFORE reading any file bytes
  const pathViolations = inspectExperienceStoreSymlinkAndBounds(resolvedDir);
  if (pathViolations.length > 0) {
    return {
      ok: false,
      errors: pathViolations,
      fingerprint: '',
      recordedFingerprint: null,
      summary: emptySummary,
    };
  }

  const summary = getExperienceStoreSummary(resolvedDir);
  const errors: string[] = [];

  if (lstatOrNull(resolvedDir)?.isDirectory()) {
    const dirEntries = fs.readdirSync(resolvedDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const dirEntry of dirEntries) {
      const entryPath = path.join(resolvedDir, dirEntry.name);
      if (dirEntry.isSymbolicLink() || lstatOrNull(entryPath)?.isSymbolicLink()) {
        errors.push(`Symlink entry "${dirEntry.name}" is prohibited inside .agents/experiences.`);
        continue;
      }
      if (!dirEntry.isDirectory()) {
        if (dirEntry.name !== 'INDEX.md') {
          errors.push(
            `Unexpected unregistered file "${dirEntry.name}" at root of experience store.`,
          );
        }
        continue;
      }
      const slugCheck = validateDomainSlugStrict(dirEntry.name);
      if (!slugCheck.ok && slugCheck.error) {
        errors.push(`Invalid domain directory "${dirEntry.name}": ${slugCheck.error}`);
      }
      const slugChildren = fs.readdirSync(entryPath, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const child of slugChildren) {
        const childPath = path.join(entryPath, child.name);
        if (child.isSymbolicLink() || lstatOrNull(childPath)?.isSymbolicLink()) {
          errors.push(`Symlink "${child.name}" is prohibited inside "${dirEntry.name}".`);
          continue;
        }
        if (child.isDirectory() || child.name !== 'EXPERIENCE.md') {
          errors.push(
            `Unexpected unregistered entry "${dirEntry.name}/${child.name}" inside experience domain "${dirEntry.name}".`,
          );
        }
      }
    }
  }

  const indexPath = path.join(resolvedDir, 'INDEX.md');
  const parsedIndex = parseIndexMarkdown(indexPath);

  if (!fs.existsSync(indexPath)) {
    errors.push(`Missing experience INDEX.md at ${indexPath}.`);
  } else {
    if (lstatOrNull(indexPath)?.isSymbolicLink()) {
      errors.push('INDEX.md cannot be a symlink.');
    }
    const indexRaw = parsedIndex.rawContent;
    validateIndexMarkdownContent(indexRaw, parsedIndex, errors);

    if (indexRaw.length > EXPERIENCE_INDEX_CHAR_CAP) {
      errors.push(
        `Experience INDEX.md exceeds cap: ${indexRaw.length} > ${EXPERIENCE_INDEX_CHAR_CAP} chars.`,
      );
    }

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
    for (const unknownErr of parsedFile.unknownFields) {
      errors.push(`[${slug}] ${unknownErr}`);
    }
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

function measureRulesCharsForDir(rulesDir: string): {
  chars: number;
  violations: string[];
} {
  const violations: string[] = [];
  const resolvedRulesDir = path.resolve(rulesDir);
  const parentAgentsDir = path.dirname(resolvedRulesDir);
  if (path.basename(parentAgentsDir) === '.agents') {
    const parentStat = lstatOrNull(parentAgentsDir);
    if (parentStat?.isSymbolicLink()) {
      violations.push(`Symlink .agents directory rejected for rules: ${parentAgentsDir}`);
      return { chars: 0, violations };
    }
  }
  const rulesDirStat = lstatOrNull(resolvedRulesDir);
  if (!rulesDirStat) {
    return { chars: 0, violations };
  }
  if (rulesDirStat.isSymbolicLink()) {
    violations.push(`Symlink rules directory rejected: ${resolvedRulesDir}`);
    return { chars: 0, violations };
  }
  if (!rulesDirStat.isDirectory()) {
    return { chars: 0, violations };
  }

  let total = 0;
  for (const file of fs.readdirSync(resolvedRulesDir).sort()) {
    if (!file.endsWith('.md')) continue;
    const p = path.join(resolvedRulesDir, file);
    const stat = lstatOrNull(p);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      violations.push(`Symlink rule file rejected: ${p}`);
      continue;
    }
    if (stat.isFile()) {
      total += fs.readFileSync(p, 'utf8').length;
    }
  }
  return { chars: total, violations };
}

export interface AlwaysOnBudgetEvaluation {
  ok: boolean;
  rootInstructionChars: number;
  rulesChars: number;
  repoRulesChars: number;
  experienceIndexChars: number;
  repoRulesAndIndexChars: number;
  codexCap: number;
  indexCap: number;
  violations: string[];
}

export function evaluateAlwaysOnRepoBudget(
  params: {
    repoRoot?: string;
    rulesDir?: string;
    experiencesDir?: string;
    rulesCharsOverride?: number;
    candidateIndexMarkdown?: string;
    codexCap?: number;
    indexCap?: number;
  } = {},
): AlwaysOnBudgetEvaluation {
  const violations: string[] = [];
  const resolvedExpDir = path.resolve(
    params.experiencesDir ?? resolveDefaultExperiencesDir({ seedIfNeeded: true }),
  );
  const resolvedRulesDirExplicit = params.rulesDir ? path.resolve(params.rulesDir) : null;

  let inferredRepoRoot: string | null = params.repoRoot ? path.resolve(params.repoRoot) : null;
  if (!inferredRepoRoot) {
    if (
      path.basename(resolvedExpDir) === 'experiences' &&
      path.basename(path.dirname(resolvedExpDir)) === '.agents'
    ) {
      inferredRepoRoot = path.dirname(path.dirname(resolvedExpDir));
    } else if (
      resolvedRulesDirExplicit &&
      path.basename(resolvedRulesDirExplicit) === 'rules' &&
      path.basename(path.dirname(resolvedRulesDirExplicit)) === '.agents'
    ) {
      inferredRepoRoot = path.dirname(path.dirname(resolvedRulesDirExplicit));
    }
  }

  let rootInstructionChars = 0;
  if (inferredRepoRoot) {
    for (const rootFile of ['AGENTS.md', 'CLAUDE.md']) {
      const candidate = path.join(inferredRepoRoot, rootFile);
      const stat = lstatOrNull(candidate);
      if (!stat) continue;
      if (stat.isSymbolicLink()) {
        violations.push(`Symlink root instruction file rejected: ${candidate}`);
        continue;
      }
      if (stat.isFile()) {
        rootInstructionChars += fs.readFileSync(candidate, 'utf8').length;
      }
    }
  }

  let rulesChars = 0;
  if (typeof params.rulesCharsOverride === 'number') {
    rulesChars = params.rulesCharsOverride;
  } else {
    let rulesDirToMeasure: string | null = resolvedRulesDirExplicit;
    if (!rulesDirToMeasure && inferredRepoRoot) {
      rulesDirToMeasure = path.join(inferredRepoRoot, '.agents', 'rules');
    } else if (!rulesDirToMeasure && !params.experiencesDir) {
      rulesDirToMeasure = resolveDefaultRulesDir();
    } else if (!rulesDirToMeasure) {
      const siblingRules = path.resolve(resolvedExpDir, '../rules');
      if (lstatOrNull(siblingRules)?.isDirectory()) {
        rulesDirToMeasure = siblingRules;
      } else {
        const packageRules = resolveDefaultRulesDir();
        if (lstatOrNull(packageRules)?.isDirectory()) {
          rulesDirToMeasure = packageRules;
        }
      }
    }
    if (rulesDirToMeasure) {
      const measured = measureRulesCharsForDir(rulesDirToMeasure);
      rulesChars = measured.chars;
      violations.push(...measured.violations);
    }
  }

  let experienceIndexChars = 0;
  if (typeof params.candidateIndexMarkdown === 'string') {
    experienceIndexChars = params.candidateIndexMarkdown.length;
  } else {
    const pathViolations = inspectExperienceStoreSymlinkAndBounds(resolvedExpDir);
    if (pathViolations.length > 0) {
      violations.push(...pathViolations);
    } else {
      const indexPath = path.join(resolvedExpDir, 'INDEX.md');
      const idxStat = lstatOrNull(indexPath);
      if (idxStat?.isFile()) {
        experienceIndexChars = normalizeEol(fs.readFileSync(indexPath, 'utf8')).length;
      }
    }
  }

  const codexCap = params.codexCap ?? CODEX_ALWAYS_ON_CHAR_CAP;
  const indexCap = params.indexCap ?? EXPERIENCE_INDEX_CHAR_CAP;
  const repoRulesChars = rootInstructionChars + rulesChars;
  const repoRulesAndIndexChars = repoRulesChars + experienceIndexChars;

  if (experienceIndexChars > indexCap) {
    violations.push(
      `Experience INDEX.md exceeds cap: ${experienceIndexChars} > ${indexCap} chars.`,
    );
  }
  if (repoRulesAndIndexChars > codexCap) {
    violations.push(
      `Atomic always-on budget gate exceeded: instructions+rules (${repoRulesChars}) + INDEX.md (${experienceIndexChars}) = ${repoRulesAndIndexChars} > ${codexCap} char cap.`,
    );
  }

  return {
    ok: violations.length === 0,
    rootInstructionChars,
    rulesChars,
    repoRulesChars,
    experienceIndexChars,
    repoRulesAndIndexChars,
    codexCap,
    indexCap,
    violations,
  };
}

interface CanonicalExperienceStoreSnapshot {
  rows: string[];
  fingerprint: string;
  finalIndexMarkdown: string;
  cardContentBySlug: ReadonlyMap<string, string>;
  targetCardMarkdown?: string;
  resolvedTargetTitle?: string;
}

export function buildCanonicalExperienceStoreSnapshot(params: {
  experiencesDir: string;
  pendingMutation?: {
    domainSlug: string;
    explicitDomainTitle?: string;
    entry: DomainExperienceEntry;
  };
}): CanonicalExperienceStoreSnapshot {
  const resolvedDir = path.resolve(params.experiencesDir);
  assertCleanExperienceStorePaths(resolvedDir);
  const indexPath = path.join(resolvedDir, 'INDEX.md');
  assertPathContainedWithinRoot(resolvedDir, indexPath);
  const prevIndex = parseIndexMarkdown(indexPath);
  const prevTitleBySlug = new Map(prevIndex.domains.map((d) => [d.domainSlug, d.title]));

  const dirExists = lstatOrNull(resolvedDir)?.isDirectory() ?? false;
  const existingSubdirs = dirExists
    ? fs
        .readdirSync(resolvedDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
    : [];

  const pending = params.pendingMutation;
  const allSlugs = Array.from(
    new Set(pending ? [...existingSubdirs, pending.domainSlug] : existingSubdirs),
  ).sort();

  const rows: string[] = [];
  const cardContentBySlug = new Map<string, string>();
  let targetCardMarkdown: string | undefined;
  let resolvedTargetTitle: string | undefined;

  for (const slug of allSlugs) {
    const expPath = path.join(resolvedDir, slug, 'EXPERIENCE.md');
    if (pending && slug === pending.domainSlug) {
      const existing = lstatOrNull(expPath)?.isFile()
        ? parseExperienceMarkdownFile(expPath, slug)
        : null;
      const existingNonSlugTitle =
        existing?.title && existing.title !== slug ? existing.title : '';
      const prevIndexedTitle = prevTitleBySlug.get(slug);
      const prevNonSlugTitle =
        prevIndexedTitle && prevIndexedTitle !== slug ? prevIndexedTitle : '';
      const resolvedTitle =
        existingNonSlugTitle ||
        prevNonSlugTitle ||
        pending.explicitDomainTitle?.trim() ||
        pending.entry.domainTitle?.trim() ||
        slug;

      let relatedSkills = Array.from(
        new Set(pending.entry.relatedSkills ?? ['grounded-synthesizer', 'epistemic-auditor']),
      );
      let cues = splitCues(pending.entry.cue);
      let entries: DomainExperienceEntry[] = [];
      if (existing) {
        relatedSkills = Array.from(new Set([...existing.relatedSkills, ...relatedSkills]));
        cues = Array.from(new Set([...existing.cues, ...cues]));
        entries = existing.entries.filter((e) => e.id !== pending.entry.id);
      }
      entries.push({
        ...pending.entry,
        domainSlug: slug,
        relatedSkills,
      });

      const mergedRowCues = Array.from(
        new Set([...cues, ...entries.flatMap((e) => splitCues(e.cue))]),
      );
      const mergedRowSkills = Array.from(
        new Set([...relatedSkills, ...entries.flatMap((e) => e.relatedSkills ?? [])]),
      );

      const cardMd = serializeDomainExperienceFile({
        domainSlug: slug,
        title: resolvedTitle,
        relatedSkills: mergedRowSkills,
        cues: mergedRowCues,
        entries,
      });
      const normalizedCard = normalizeEol(cardMd);
      targetCardMarkdown = normalizedCard;
      resolvedTargetTitle = resolvedTitle;
      cardContentBySlug.set(slug, normalizedCard);
      rows.push(
        buildIndexRowForParsedCard({
          slug,
          title: resolvedTitle,
          cues: mergedRowCues,
          relatedSkills: mergedRowSkills,
          cardLength: normalizedCard.length,
        }),
      );
      continue;
    }

    if (!lstatOrNull(expPath)?.isFile()) continue;
    const rawCard = normalizeEol(fs.readFileSync(expPath, 'utf8'));
    const parsed = parseExperienceMarkdownFile(expPath, slug);
    const otherTitle =
      (parsed.title && parsed.title !== slug ? parsed.title : '') ||
      prevTitleBySlug.get(slug) ||
      parsed.title ||
      slug;
    const otherCues = Array.from(
      new Set([...parsed.cues, ...parsed.entries.flatMap((e) => splitCues(e.cue))]),
    );
    const otherSkills = Array.from(
      new Set([
        ...parsed.relatedSkills,
        ...parsed.entries.flatMap((e) => e.relatedSkills ?? []),
      ]),
    );
    cardContentBySlug.set(slug, rawCard);
    rows.push(
      buildIndexRowForParsedCard({
        slug,
        title: otherTitle,
        cues: otherCues,
        relatedSkills: otherSkills,
        cardLength: rawCard.length,
      }),
    );
  }

  // Compute canonical SHA-256 fingerprint using the identical byte layout as computeExperienceStoreFingerprint
  const placeholderIndex = renderIndexMarkdownWithFixedPointChars(rows, '0'.repeat(64));
  const rawIndexForHash = normalizeEol(placeholderIndex)
    .replace(/^storeFingerprint\s*:.*$/gm, 'storeFingerprint: __SELF__')
    .replace(/^alwaysOnChars\s*:.*$/gm, 'alwaysOnChars: __SELF__');

  const hash = crypto.createHash('sha256');
  hash.update(`INDEX.md\0${rawIndexForHash}\n`);

  const knownRelativePaths = new Set<string>(['INDEX.md']);
  for (const slug of allSlugs) {
    knownRelativePaths.add(slug);
    const cardContent = cardContentBySlug.get(slug);
    if (cardContent !== undefined) {
      const expRel = `${slug}/EXPERIENCE.md`;
      knownRelativePaths.add(expRel);
      hash.update(`${expRel}\0${cardContent}\n`);
    }
  }

  if (dirExists) {
    for (const entry of listRelativeEntriesSorted(resolvedDir)) {
      if (knownRelativePaths.has(entry.relPosix)) continue;
      if (entry.isDirectory) {
        hash.update(`EXTRA_DIR\0${entry.relPosix}\n`);
      } else {
        const content = fs.readFileSync(entry.fullPath);
        hash.update(`EXTRA_FILE\0${entry.relPosix}\0`);
        hash.update(content);
        hash.update('\n');
      }
    }
  }

  const fingerprint = hash.digest('hex');
  const finalIndexMarkdown = renderIndexMarkdownWithFixedPointChars(rows, fingerprint);

  return {
    rows,
    fingerprint,
    finalIndexMarkdown,
    cardContentBySlug,
    ...(targetCardMarkdown !== undefined ? { targetCardMarkdown } : {}),
    ...(resolvedTargetTitle !== undefined ? { resolvedTargetTitle } : {}),
  };
}

function validateCanonicalSnapshotIntegrity(params: {
  indexRaw: string;
  cardContentBySlug: ReadonlyMap<string, string>;
  expectedFingerprint: string;
}): string[] {
  const errors: string[] = [];
  const indexRaw = normalizeEol(params.indexRaw);
  const parsedIndex = parseIndexMarkdownContent(indexRaw);
  validateIndexMarkdownContent(indexRaw, parsedIndex, errors);

  if (indexRaw.length > EXPERIENCE_INDEX_CHAR_CAP) {
    errors.push(
      `Experience INDEX.md exceeds cap: ${indexRaw.length} > ${EXPERIENCE_INDEX_CHAR_CAP} chars.`,
    );
  }

  if (!parsedIndex.recordedFingerprint) {
    errors.push('INDEX.md frontmatter is missing "storeFingerprint".');
  } else if (!/^[0-9a-f]{64}$/i.test(parsedIndex.recordedFingerprint)) {
    errors.push(`INDEX.md storeFingerprint format invalid: "${parsedIndex.recordedFingerprint}".`);
  } else if (parsedIndex.recordedFingerprint !== params.expectedFingerprint) {
    errors.push(
      `INDEX.md storeFingerprint mismatch: recorded=${parsedIndex.recordedFingerprint}, live=${params.expectedFingerprint}.`,
    );
  }

  if (parsedIndex.recordedAlwaysOnChars === null) {
    errors.push('INDEX.md frontmatter is missing integer "alwaysOnChars".');
  } else if (parsedIndex.recordedAlwaysOnChars !== indexRaw.length) {
    errors.push(
      `INDEX.md alwaysOnChars mismatch: recorded=${parsedIndex.recordedAlwaysOnChars}, actual=${indexRaw.length}.`,
    );
  }

  const snapshotSlugs = new Set(params.cardContentBySlug.keys());
  const indexedBySlug = new Map(parsedIndex.domains.map((d) => [d.domainSlug, d]));

  for (const row of parsedIndex.domains) {
    const rawCard = params.cardContentBySlug.get(row.domainSlug);
    if (rawCard === undefined) {
      errors.push(`INDEX.md references missing domain card "${row.domainSlug}/EXPERIENCE.md".`);
    } else if (row.cardChars !== rawCard.length) {
      errors.push(
        `INDEX.md cardChars mismatch for "${row.domainSlug}": recorded=${row.cardChars}, actual=${rawCard.length}.`,
      );
    }
  }

  for (const slug of snapshotSlugs) {
    if (!indexedBySlug.has(slug)) {
      errors.push(
        `On-disk experience card "${slug}/EXPERIENCE.md" is missing from INDEX.md whitelist.`,
      );
    }
  }

  for (const [slug, rawCardContent] of params.cardContentBySlug.entries()) {
    const slugCheck = validateDomainSlugStrict(slug);
    if (!slugCheck.ok && slugCheck.error) {
      errors.push(`Invalid domain directory "${slug}": ${slugCheck.error}`);
    }
    const rawCard = normalizeEol(rawCardContent);
    const parsedFile = parseExperienceMarkdownContent(rawCard, slug);
    for (const unknownErr of parsedFile.unknownFields) {
      errors.push(`[${slug}] ${unknownErr}`);
    }
    if (parsedFile.headerDomainSlug && parsedFile.headerDomainSlug !== slug) {
      errors.push(
        `Domain header "${parsedFile.headerDomainSlug}" inside "${slug}/EXPERIENCE.md" does not match directory slug "${slug}".`,
      );
    }
    if (parsedFile.entries.length === 0) {
      errors.push(`Domain "${slug}/EXPERIENCE.md" contains zero structured experience cards.`);
      continue;
    }
    for (const entry of parsedFile.entries) {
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

  return errors;
}

export function syncExperienceIndex(experiencesDir?: string): {
  fingerprint: string;
  indexPath: string;
  alwaysOnChars: number;
} {
  const resolvedDir = path.resolve(
    experiencesDir ?? resolveDefaultExperiencesDir({ seedIfNeeded: true }),
  );
  assertCleanExperienceStorePaths(resolvedDir);
  const indexPath = path.join(resolvedDir, 'INDEX.md');
  assertPathContainedWithinRoot(resolvedDir, indexPath);

  const snapshot = buildCanonicalExperienceStoreSnapshot({
    experiencesDir: resolvedDir,
  });
  const snapshotErrors = validateCanonicalSnapshotIntegrity({
    indexRaw: snapshot.finalIndexMarkdown,
    cardContentBySlug: snapshot.cardContentBySlug,
    expectedFingerprint: snapshot.fingerprint,
  });
  if (snapshotErrors.length > 0) {
    throw new Error(
      `Refusing syncExperienceIndex on invalid experience snapshot: ${snapshotErrors.join('; ')}`,
    );
  }

  fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o755 });
  fs.writeFileSync(indexPath, snapshot.finalIndexMarkdown, {
    encoding: 'utf8',
    mode: 0o644,
  });
  clearExperienceSummaryCache(resolvedDir);
  getExperienceStoreSummary(resolvedDir);

  return {
    fingerprint: snapshot.fingerprint,
    indexPath,
    alwaysOnChars: snapshot.finalIndexMarkdown.length,
  };
}

export function ingestExperienceEntry(params: {
  experiencesDir?: string;
  repoRoot?: string;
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

  const resolvedDir = path.resolve(
    params.experiencesDir ?? resolveDefaultExperiencesDir({ seedIfNeeded: true }),
  );
  const domainDir = path.join(resolvedDir, cleanSlug);
  const expPath = path.join(domainDir, 'EXPERIENCE.md');

  try {
    assertCleanExperienceStorePaths(resolvedDir);
    assertPathContainedWithinRoot(resolvedDir, domainDir);
    assertPathContainedWithinRoot(resolvedDir, expPath);
  } catch (err) {
    return {
      ok: false,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }

  // Pre-mutation integrity gate: NEVER allow new writes to launder/re-sign a tampered or dirty store
  if (lstatOrNull(resolvedDir)?.isDirectory() && fs.readdirSync(resolvedDir).length > 0) {
    const precheck = validateExperienceStore(resolvedDir);
    if (!precheck.ok) {
      return {
        ok: false,
        errors: [
          `Refusing ingestExperienceEntry: existing experience store failed integrity check (${precheck.errors.join('; ')})`,
        ],
      };
    }
  }

  // Check loose normalization collisions with existing domain folders (e.g. a-b vs ab)
  if (lstatOrNull(resolvedDir)?.isDirectory() && !lstatOrNull(domainDir)) {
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

  // Single byte source for both pre-write budget gate and on-disk write
  const snapshot = buildCanonicalExperienceStoreSnapshot({
    experiencesDir: resolvedDir,
    pendingMutation: {
      domainSlug: cleanSlug,
      explicitDomainTitle: params.domainTitle ?? params.entry.domainTitle,
      entry: params.entry,
    },
  });

  const budgetEval = evaluateAlwaysOnRepoBudget({
    repoRoot: params.repoRoot,
    rulesDir: params.rulesDir,
    experiencesDir: resolvedDir,
    rulesCharsOverride: params.rulesCharsOverride,
    candidateIndexMarkdown: snapshot.finalIndexMarkdown,
    codexCap: params.maxRepoAlwaysOnChars,
  });

  if (!budgetEval.ok) {
    return {
      ok: false,
      errors: budgetEval.violations,
    };
  }

  const snapshotErrors = validateCanonicalSnapshotIntegrity({
    indexRaw: snapshot.finalIndexMarkdown,
    cardContentBySlug: snapshot.cardContentBySlug,
    expectedFingerprint: snapshot.fingerprint,
  });
  if (snapshotErrors.length > 0) {
    return {
      ok: false,
      errors: snapshotErrors,
    };
  }

  fs.mkdirSync(domainDir, { recursive: true, mode: 0o755 });
  fs.writeFileSync(expPath, snapshot.targetCardMarkdown!, {
    encoding: 'utf8',
    mode: 0o644,
  });
  const indexPath = path.join(resolvedDir, 'INDEX.md');
  assertPathContainedWithinRoot(resolvedDir, indexPath);
  fs.writeFileSync(indexPath, snapshot.finalIndexMarkdown, {
    encoding: 'utf8',
    mode: 0o644,
  });
  clearExperienceSummaryCache(resolvedDir);
  const summary = getExperienceStoreSummary(resolvedDir);

  return {
    ok: true,
    errors: [],
    fingerprint: snapshot.fingerprint,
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
  const resolvedDir = path.resolve(
    params.experiencesDir ?? resolveDefaultExperiencesDir({ seedIfNeeded: true }),
  );
  const domainDir = path.join(resolvedDir, cleanSlug);
  const expPath = path.join(domainDir, 'EXPERIENCE.md');

  assertCleanExperienceStorePaths(resolvedDir);
  assertPathContainedWithinRoot(resolvedDir, domainDir);
  assertPathContainedWithinRoot(resolvedDir, expPath);

  // Pre-mutation integrity gate: NEVER allow remove to re-sign/launder an already-tampered store
  if (lstatOrNull(resolvedDir)?.isDirectory() && fs.readdirSync(resolvedDir).length > 0) {
    const precheck = validateExperienceStore(resolvedDir);
    if (!precheck.ok) {
      throw new Error(
        `Refusing removeExperienceEntry on invalid/tampered experience store: ${precheck.errors.join('; ')}`,
      );
    }
  }

  if (!lstatOrNull(expPath)?.isFile()) {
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
      { encoding: 'utf8', mode: 0o644 },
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
  const resolvedDir = path.resolve(
    params.experiencesDir ?? resolveDefaultExperiencesDir({ seedIfNeeded: true }),
  );
  const sourcesCount = params.workspace?.sources?.length ?? 0;
  const slicesCount = params.workspace?.slices?.length ?? 0;
  const isColdStart = sourcesCount === 0 && slicesCount === 0;

  if (isColdStart) {
    try {
      const summary = getExperienceStoreSummary(resolvedDir);
      return {
        isColdStart: true,
        storeValid: true,
        matchedDomains: [],
        entries: [],
        injectedPromptBlock: '',
        fingerprint: summary.fingerprint,
      };
    } catch {
      return {
        isColdStart: true,
        storeValid: false,
        matchedDomains: [],
        entries: [],
        injectedPromptBlock: '',
        fingerprint: 'integrity_blocked',
      };
    }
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

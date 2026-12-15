import fs from 'node:fs';
import path from 'node:path';
import type { StudioState } from '../../src/domain/apiTypes';
import { resolvePackageRoot } from '../runtimePaths';
import {
  AGY_ALWAYS_ON_CHAR_CAP,
  CODEX_ALWAYS_ON_CHAR_CAP,
  CODEX_REPO_TARGET_CHAR_CAP,
  EXPERIENCE_INDEX_CHAR_CAP,
  ON_DEMAND_TURN_EXPERIENCE_CAP_CHARS,
  evaluateAlwaysOnRepoBudget,
  validateExperienceStore,
} from './experienceStore';

export {
  CODEX_ALWAYS_ON_CHAR_CAP,
  CODEX_REPO_TARGET_CHAR_CAP,
  AGY_ALWAYS_ON_CHAR_CAP,
  EXPERIENCE_INDEX_CHAR_CAP,
  ON_DEMAND_TURN_EXPERIENCE_CAP_CHARS,
};

export const SCANNED_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.md',
  '.json',
  '.py',
]);

const GLOBAL_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '__pycache__',
  '.venv',
]);

const ROOT_ARTIFACT_SKIP_DIRS = new Set([
  'dist',
  'dist-cli',
  'release',
  'build',
  '.fieldnotes-data',
  'test-results',
  '.pytest_cache',
  'coverage',
  '.tsc-tmp',
]);

// Construct banned patterns from split fragments so this gate module contains zero literal leaked tokens.
const GRADER_VERDICT_MARKERS: ReadonlyArray<{ label: string; needle: string }> = [
  { label: 'det_summary', needle: ['deterministic', 'eval', 'summary'].join('_') },
  { label: 'det_result', needle: ['deterministic', 'eval', 'result'].join('_') },
  { label: 'judge_status', needle: ['judge', 'scope', 'and', 'deterministic', 'status'].join('_') },
  { label: 'judge_findings', needle: ['Judge', 'findings', 'on', 'the', 'rendered', 'result'].join(' ') },
  { label: 'passed_count', needle: ['"passed', 'count"'].join('_') },
  { label: 'pass_rate', needle: ['"pass', 'rate"'].join('_') },
  { label: 'test_pass_rate', needle: ['"test', 'pass', 'rate"'].join('_') },
  { label: 'rubrics_json', needle: ['RUB', 'RICS.json'].join('') },
];

const BANNED_META_WORD_RE = new RegExp(
  `\\b(?:${[
    'bench' + 'mark',
    'eval' + 'uation',
    'grad' + 'er',
    'rub' + 'ric',
    'sco' + 're',
  ].join('|')})\\b`,
  'gi',
);

const META_FIELD_KEY_RE = new RegExp(
  `(${[
    ['selection', 'lead'].join('_'),
    'selectionLead',
    ['tie', 'breaker'].join('_'),
    'tieBreaker',
    ['post', 'hoc', 'rule'].join('_'),
    'postHocRule',
    ['meta', 'prompt'].join('_'),
    'metaPrompt',
    ['eval', 'prompt'].join('_'),
    'evalPrompt',
  ].join('|')})`,
  'i',
);

const DANGEROUS_CLI_FLAG = ['--dangerously', 'bypass', 'approvals', 'and', 'sandbox'].join('-');
const ANTI_LAUNDERING_TYPO = ['merging', 'an', 'edit', 'launders', 'it'].join(' ');
const LEGACY_DEAD_CONTAINER_PATH = ['', 'app', 'applet'].join('/');
const COUNT_SPLICING_BUGS = [
  ['max(k-1,', '2)/k'].join(''),
  ['max(k - 1,', '2)/k'].join(''),
  ['max(k-1,', '2) / k'].join(''),
];

const SECRET_RULES: ReadonlyArray<{
  label: string;
  regex: RegExp;
  exemptRelativePaths?: ReadonlySet<string>;
}> = [
  {
    label: 'Google API key',
    regex: new RegExp(
      `${['AI', 'za'].join('')}(?!Sy-test-|Sy-timeout-|Sy-fallback-|SyTestSecretKey_|SyMockGeminiSecretKey_|SyRealFallbackGoogleKey_)[0-9A-Za-z_-]{20,}`,
      'g',
    ),
  },
  {
    label: 'OpenAI/Anthropic token',
    regex: new RegExp(
      `(?:${['sk', 'proj'].join('-')}-|${['sk', 'live'].join('-')}-|${['sk', 'ant'].join('-')}-|${['sk', 'svcacct'].join('-')}-)(?!test-token-|env-override-|mock-|dummy-|fixture-)[A-Za-z0-9_-]{16,}`,
      'g',
    ),
  },
  {
    label: 'GitHub PAT',
    regex: new RegExp(
      `(?:${['ghp', ''].join('_')}|${['gho', ''].join('_')}|${['ghu', ''].join('_')}|${['github', 'pat', ''].join('_')})[A-Za-z0-9_]{20,}`,
      'g',
    ),
  },
  {
    label: 'AWS Access Key',
    regex: new RegExp(`${['AK', 'IA'].join('')}[0-9A-Z]{16}`, 'g'),
  },
  {
    label: 'Private key PEM block',
    regex: new RegExp(
      `${['-----BEGIN ', '(?:RSA |EC |OPENSSH )?PRIVATE KEY-----'].join('')}`,
      'g',
    ),
  },
];

const DIAGNOSTIC_REDACTION_PATTERNS: ReadonlyArray<RegExp> = [
  new RegExp(`${['AI', 'za'].join('')}[0-9A-Za-z_-]{16,}`, 'g'),
  new RegExp(`sk-(?:ant-api03-|proj-|live-|test-|svcacct-)?[A-Za-z0-9_-]{10,}`, 'gi'),
  new RegExp(`(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{12,}`, 'g'),
  new RegExp(`${['AK', 'IA'].join('')}[0-9A-Z]{12,}`, 'g'),
  /Bearer\s+[A-Za-z0-9._-]{8,}/gi,
  /(?:api[_-]?key|secret|token|password)\s*[:=]\s*["']?[A-Za-z0-9._-]{8,}["']?/gi,
  /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+|PRIVATE\s+)?KEY-----[\s\S]*?(?:-----END[^\n]+KEY-----|$)/g,
];

export function redactSensitiveDiagnosticText(text: string): string {
  if (!text) return text;
  let redacted = text;
  for (const pat of DIAGNOSTIC_REDACTION_PATTERNS) {
    pat.lastIndex = 0;
    redacted = redacted.replace(pat, '[REDACTED]');
  }
  return redacted;
}

export function extractEffectiveExtension(entryName: string): string {
  const lower = entryName.toLowerCase();
  if (lower.startsWith('.') && lower.indexOf('.', 1) === -1) {
    return lower;
  }
  return path.extname(lower);
}

export interface BudgetFinding {
  category:
    | 'budget'
    | 'skill_contract'
    | 'experience_store'
    | 'grader_marker'
    | 'banned_meta_word'
    | 'dangerous_flag'
    | 'defect_pattern'
    | 'secret_leak'
    | 'file_read_error';
  file?: string;
  line?: number;
  column?: number;
  message: string;
  snippet?: string;
}

export function createSanitizedHarnessGateError(rawErr: unknown): Error {
  const rawMsg =
    rawErr instanceof Error ? rawErr.message : String(rawErr ?? 'Unexpected harness gate error');
  const sanitized = new Error(redactSensitiveDiagnosticText(rawMsg));
  sanitized.name = rawErr instanceof Error && rawErr.name ? rawErr.name : 'Error';
  const code = (rawErr as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string' && code) {
    (sanitized as NodeJS.ErrnoException).code = code;
  }
  if (rawErr instanceof Error && typeof rawErr.stack === 'string') {
    sanitized.stack = redactSensitiveDiagnosticText(rawErr.stack);
  } else if (typeof sanitized.stack === 'string') {
    sanitized.stack = redactSensitiveDiagnosticText(sanitized.stack);
  }
  delete (sanitized as unknown as Record<string, unknown>).path;
  delete (sanitized as unknown as Record<string, unknown>).dest;
  delete (sanitized as unknown as Record<string, unknown>).cause;
  return sanitized;
}

export interface HarnessBudgetMetrics {
  codexCap: number;
  codexTargetCap: number;
  agyCap: number;
  repoRulesChars: number;
  repoRulesAndIndexChars: number;
  experienceIndexChars: number;
  sidekickSystemPromptChars: number;
  toolSchemaCatalogChars: number;
  onDemandExperienceCapChars: number;
  totalOnDemandExperienceCardsChars: number;
  combinedAgyAlwaysOnChars: number;
  combinedRuntimeSurfaceChars: number;
  skillMdCount: number;
  scannedFileCount: number;
  scannedUnderscoreFileCount: number;
  experienceFingerprint: string | null;
}

export interface HarnessBudgetGateReport {
  ok: boolean;
  metrics: HarnessBudgetMetrics;
  findings: BudgetFinding[];
}

export interface HarnessBudgetGateOptions {
  repoRoot?: string;
  codexCap?: number;
  agyCap?: number;
  /** Override Sidekick base system prompt length (used by unit tests for negative cap testing). */
  sidekickPromptCharsOverride?: number;
  /** Require `.agents/experiences` directory to exist and validate cleanly. Defaults to true when present. */
  requireExperienceStore?: boolean;
  /** Optional file reader override for deterministic EACCES testing (including root containers). */
  readFileSyncFn?: (filePath: string, encoding: BufferEncoding) => string;
}

const VALID_STAGES = new Set([
  'sources',
  'ontology',
  'studio',
  'synthesis',
  'design',
  'all',
]);

function stripUnquotedYamlComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && raw[i - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function isEmptyOrNullYamlValue(val: string): boolean {
  const cleaned = val.trim().replace(/^['"]|['"]$/g, '').toLowerCase();
  return (
    !cleaned ||
    cleaned === 'null' ||
    cleaned === '~' ||
    cleaned === '[]' ||
    cleaned === '{}' ||
    cleaned === 'none' ||
    cleaned === 'undefined'
  );
}

function isInvalidYamlTriggerScalar(val: string): boolean {
  const stripped = stripUnquotedYamlComment(val);
  if (!stripped || isEmptyOrNullYamlValue(stripped)) return true;
  const unquoted = stripped.replace(/^['"]|['"]$/g, '').trim().toLowerCase();
  if (
    !unquoted ||
    unquoted === 'false' ||
    unquoted === 'true' ||
    /^-?\d+(?:\.\d+)?$/.test(unquoted)
  ) {
    return true;
  }
  return isEmptyOrNullYamlValue(unquoted);
}

export function parseSkillFrontmatterFields(markdown: string): {
  hasFrontmatter: boolean;
  name: string;
  description: string;
  stage: string;
  triggers: string[];
  rawFrontmatter: string;
} {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) {
    return {
      hasFrontmatter: false,
      name: '',
      description: '',
      stage: '',
      triggers: [],
      rawFrontmatter: '',
    };
  }

  const rawFrontmatter = match[1] ?? '';
  const lines = rawFrontmatter.split(/\r?\n/);

  let name = '';
  let description = '';
  let stage = '';
  const triggers: string[] = [];
  let inTriggersList = false;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? '';
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (inTriggersList) {
      // Unindented key starts a new frontmatter field and terminates triggers list
      if (/^[A-Za-z0-9_-]+\s*:/.test(rawLine) && !/^\s/.test(rawLine)) {
        inTriggersList = false;
      } else if (/^\s*-\s*(.*)$/.test(rawLine)) {
        const rawItem = stripUnquotedYamlComment(rawLine.replace(/^\s*-\s*/, ''));
        if (!isInvalidYamlTriggerScalar(rawItem)) {
          const item = rawItem.replace(/^['"]|['"]$/g, '').trim();
          if (item) {
            triggers.push(item);
          }
        }
        continue;
      } else {
        // Non-list line inside indented block ends list cleanly unless continuation
        if (!/^\s+/.test(rawLine)) {
          inTriggersList = false;
        } else {
          continue;
        }
      }
    }

    const kv = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1] ?? '';
    // Strip trailing inline YAML comment outside quotes before checking value
    const valUncommented = stripUnquotedYamlComment(kv[2] ?? '');
    const val = valUncommented.replace(/^['"]|['"]$/g, '').trim();

    if (key === 'name') {
      name = isEmptyOrNullYamlValue(valUncommented) ? '' : val;
    } else if (key === 'description') {
      description = isEmptyOrNullYamlValue(valUncommented) ? '' : val;
    } else if (key === 'stage') {
      stage = isEmptyOrNullYamlValue(valUncommented) ? '' : val;
    } else if (key === 'triggers') {
      if (valUncommented.startsWith('[') && valUncommented.endsWith(']')) {
        const inner = valUncommented.slice(1, -1).trim();
        if (inner) {
          for (const part of inner.split(',')) {
            const rawPart = stripUnquotedYamlComment(part);
            if (!isInvalidYamlTriggerScalar(rawPart)) {
              const cleaned = rawPart.replace(/^['"]|['"]$/g, '').trim();
              if (cleaned) {
                triggers.push(cleaned);
              }
            }
          }
        }
      } else if (
        valUncommented === '|' ||
        valUncommented === '|-' ||
        valUncommented === '>' ||
        valUncommented === '>-' ||
        valUncommented === ''
      ) {
        inTriggersList = true;
      } else if (!isInvalidYamlTriggerScalar(valUncommented) && val) {
        triggers.push(val);
      }
    }
  }

  return {
    hasFrontmatter: true,
    name,
    description,
    stage,
    triggers,
    rawFrontmatter,
  };
}

function checkFilePathSecretRules(
  relPosix: string,
  findings: BudgetFinding[],
): void {
  for (const secretRule of SECRET_RULES) {
    if (secretRule.exemptRelativePaths?.has(relPosix)) continue;
    secretRule.regex.lastIndex = 0;
    const pathHit = secretRule.regex.exec(relPosix);
    if (pathHit) {
      findings.push({
        category: 'secret_leak',
        file: redactSensitiveDiagnosticText(relPosix),
        line: 1,
        message: `Potential ${secretRule.label} signature detected in file path ([REDACTED])`,
        snippet: redactSensitiveDiagnosticText(relPosix),
      });
    }
  }
}

function walkRepoFiles(
  dirPath: string,
  results: string[],
  repoRoot: string,
  findings: BudgetFinding[],
): void {
  let exists = false;
  try {
    exists = fs.existsSync(dirPath);
  } catch (existsErr) {
    const relDirPosix =
      path.relative(repoRoot, path.resolve(dirPath)).split(path.sep).join('/') || '.';
    if (relDirPosix !== '.') {
      checkFilePathSecretRules(relDirPosix, findings);
    }
    const rawMsg = existsErr instanceof Error ? existsErr.message : String(existsErr);
    findings.push({
      category: 'file_read_error',
      file: redactSensitiveDiagnosticText(relDirPosix),
      line: 1,
      message: redactSensitiveDiagnosticText(`Failed to inspect path: ${rawMsg}`),
    });
    return;
  }
  if (!exists) return;

  const resolvedDir = path.resolve(dirPath);
  const isAtRepoRoot = resolvedDir === repoRoot;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
  } catch (dirErr) {
    const relDirPosix = path.relative(repoRoot, resolvedDir).split(path.sep).join('/') || '.';
    if (relDirPosix !== '.') {
      checkFilePathSecretRules(relDirPosix, findings);
    }
    const errObj = dirErr as NodeJS.ErrnoException | undefined;
    const errCode = typeof errObj?.code === 'string' && errObj.code ? ` (${errObj.code})` : '';
    const rawMsg = dirErr instanceof Error ? dirErr.message : String(dirErr);
    findings.push({
      category: 'file_read_error',
      file: redactSensitiveDiagnosticText(relDirPosix),
      line: 1,
      message: redactSensitiveDiagnosticText(`Failed to read directory${errCode}: ${rawMsg}`),
    });
    return;
  }

  for (const entry of entries) {
    if (GLOBAL_SKIP_DIRS.has(entry.name)) continue;
    if (isAtRepoRoot && ROOT_ARTIFACT_SKIP_DIRS.has(entry.name)) continue;
    const fullPath = path.join(resolvedDir, entry.name);
    if (entry.isDirectory()) {
      walkRepoFiles(fullPath, results, repoRoot, findings);
    } else if (entry.isFile()) {
      const ext = extractEffectiveExtension(entry.name);
      if (SCANNED_EXTENSIONS.has(ext)) {
        results.push(fullPath);
      }
    }
  }
}

function computeLineNumber(content: string, index: number): number {
  if (index <= 0) return 1;
  let line = 1;
  for (let i = 0; i < index && i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function isMetaPromptSurfaceFile(relPosix: string): boolean {
  if (relPosix.endsWith('/SKILL.md') || relPosix === 'SKILL.md') return true;
  if (relPosix.startsWith('.agents/') && relPosix.endsWith('.md')) return true;
  if (relPosix === 'server/orchestrator/agentHarness.ts') return true;
  if (relPosix === 'server/agent/skillTools.ts') return true;
  if (
    relPosix.startsWith('server/harness/') &&
    !relPosix.includes('__tests__') &&
    relPosix.endsWith('.ts')
  ) {
    return true;
  }
  return false;
}

function createBudgetCheckWorkspaceFixture(): StudioState {
  return {
    projectId: 'PROJ-BUDGET-CHECK',
    projectTitle: 'Budget Gate Fixture',
    caseDossierTitle: 'Budget Gate Fixture',
    activeStage: 'studio',
    activeLens: 'default',
    schemaVersion: 1,
    ontologyColdStart: false,
    sources: [],
    slices: [],
    lenses: [],
    entityTypes: [],
    relationTypes: [],
    canonicalNodes: [],
    relations: [],
    artifacts: [],
    latestArtifact: null,
    messages: [],
    curationScope: null,
    auditFindings: [],
  } as unknown as StudioState;
}

async function measureLiveSidekickAndToolSurfaceChars(): Promise<{
  sidekickSystemPromptChars: number;
  toolSchemaCatalogChars: number;
}> {
  const [{ buildAgentSystemPrompt }, { defaultSkillRegistry }, { FIELDNOTES_AGENT_TOOLS }] =
    await Promise.all([
      import('../orchestrator/agentHarness'),
      import('../skills/registry'),
      import('../agent/skillTools'),
    ]);
  const prompt = buildAgentSystemPrompt(
    defaultSkillRegistry,
    createBudgetCheckWorkspaceFixture(),
    'studio',
    null,
  );
  const toolCatalog = JSON.stringify(
    FIELDNOTES_AGENT_TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      schema: t.jsonSchema,
    })),
  );
  return {
    sidekickSystemPromptChars: prompt.length,
    toolSchemaCatalogChars: toolCatalog.length,
  };
}

function collectMetaFieldBlock(lines: string[], startIndex: number): string {
  const startLine = lines[startIndex] ?? '';
  const startIndentMatch = startLine.match(/^(\s*)/);
  const baseIndent = startIndentMatch?.[1]?.length ?? 0;
  const collected: string[] = [startLine];

  const isMultilineHeader =
    /[:=]\s*(?:['"`|>{[]|\[|\(|\\$|$)/.test(startLine.trimEnd()) ||
    /[{[(]\s*$/.test(startLine.trimEnd());
  if (!isMultilineHeader) {
    return startLine;
  }

  let braceDepth =
    (startLine.match(/[{[(]/g)?.length ?? 0) - (startLine.match(/[}\])]/g)?.length ?? 0);
  const backtickOdd = (raw: string) => ((raw.match(/`/g)?.length ?? 0) % 2) === 1;
  let inBacktick = backtickOdd(startLine);

  for (let j = startIndex + 1; j < lines.length; j += 1) {
    const nextLine = lines[j] ?? '';
    const trimmed = nextLine.trim();

    if (!inBacktick && braceDepth <= 0) {
      if (trimmed === '' && j > startIndex + 1) {
        break;
      }
      const nextIndent = nextLine.match(/^(\s*)/)?.[1]?.length ?? 0;
      const startsNewSiblingKey =
        trimmed !== '' &&
        nextIndent <= baseIndent &&
        /^[A-Za-z0-9_"'[\]]+\s*[:=]/.test(trimmed) &&
        !trimmed.startsWith('+') &&
        !trimmed.startsWith(',');
      if (startsNewSiblingKey) {
        break;
      }
    }

    collected.push(nextLine);
    if (backtickOdd(nextLine)) {
      inBacktick = !inBacktick;
    }
    braceDepth +=
      (nextLine.match(/[{[(]/g)?.length ?? 0) - (nextLine.match(/[}\])]/g)?.length ?? 0);

    if (!inBacktick && braceDepth <= 0 && (trimmed.endsWith('`') || trimmed.endsWith("',") || trimmed.endsWith('",') || trimmed.endsWith('];') || trimmed.endsWith('};'))) {
      // One trailing closing check is enough to stop multiline literal cleanly
      if (trimmed === '};' || trimmed === '];' || trimmed === '}' || trimmed === ']') {
        break;
      }
    }
  }

  return collected.join('\n');
}

function checkMetaFieldsInContent(
  content: string,
  relPosix: string,
  findings: BudgetFinding[],
): void {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const fieldKeyMatch = META_FIELD_KEY_RE.exec(line);
    if (!fieldKeyMatch) continue;
    const matchedKey = fieldKeyMatch[1] ?? 'meta_field';
    const col = (fieldKeyMatch.index ?? 0) + 1;
    const block = collectMetaFieldBlock(lines, i);
    const match = block.match(BANNED_META_WORD_RE);
    if (match && match.length > 0) {
      const terms = Array.from(new Set(match.map((m) => m.toLowerCase()))).join(', ');
      // Never include raw line snippets in diagnostic messages so neighboring secrets can never leak to stderr.
      findings.push({
        category: 'banned_meta_word',
        file: relPosix,
        line: i + 1,
        column: col,
        message: `Banned meta-prompt term (${terms}) detected in field "${matchedKey}" ([REDACTED])`,
      });
    }
  }
}

export async function runHarnessBudgetGate(
  options: HarnessBudgetGateOptions = {},
): Promise<HarnessBudgetGateReport> {
  try {
    const defaultRoot = resolvePackageRoot(import.meta.url);
    const repoRoot = path.resolve(options.repoRoot ?? defaultRoot);
    const codexCap = options.codexCap ?? CODEX_ALWAYS_ON_CHAR_CAP;
    const agyCap = options.agyCap ?? AGY_ALWAYS_ON_CHAR_CAP;
    const readFileUtf8 =
      options.readFileSyncFn ?? ((filePath: string, encoding: BufferEncoding) => fs.readFileSync(filePath, encoding));
    const findings: BudgetFinding[] = [];

    // 1. Measure separated surface character budgets via single shared calculator
    const experiencesDir = path.join(repoRoot, '.agents', 'experiences');
    let repoRulesChars = 0;
    let experienceIndexChars = 0;
    let repoRulesAndIndexChars = 0;
    try {
      const repoBudget = evaluateAlwaysOnRepoBudget({
        repoRoot,
        rulesDir: path.join(repoRoot, '.agents', 'rules'),
        experiencesDir,
        codexCap,
        indexCap: EXPERIENCE_INDEX_CHAR_CAP,
      });
      repoRulesChars = repoBudget.repoRulesChars;
      experienceIndexChars = repoBudget.experienceIndexChars;
      repoRulesAndIndexChars = repoBudget.repoRulesAndIndexChars;

      if (experienceIndexChars > EXPERIENCE_INDEX_CHAR_CAP) {
        findings.push({
          category: 'budget',
          file: '.agents/experiences/INDEX.md',
          message: `Experience INDEX.md exceeds cap: ${experienceIndexChars} > ${EXPERIENCE_INDEX_CHAR_CAP} chars`,
        });
      }

      for (const budgetViolation of repoBudget.violations) {
        if (
          !budgetViolation.includes('INDEX.md exceeds cap') &&
          !budgetViolation.includes('Atomic always-on budget gate exceeded') &&
          !budgetViolation.includes('experience store')
        ) {
          findings.push({
            category: 'budget',
            file: '.agents/rules',
            message: redactSensitiveDiagnosticText(budgetViolation),
          });
        }
      }
    } catch (budgetErr) {
      const errObj = budgetErr as NodeJS.ErrnoException | undefined;
      const errCode = typeof errObj?.code === 'string' && errObj.code ? ` (${errObj.code})` : '';
      const rawMsg = budgetErr instanceof Error ? budgetErr.message : String(budgetErr);
      findings.push({
        category: 'file_read_error',
        file: '.agents/rules',
        line: 1,
        message: redactSensitiveDiagnosticText(
          `Failed to evaluate always-on repository budget${errCode}: ${rawMsg}`,
        ),
      });
    }

    const liveSidekick = await measureLiveSidekickAndToolSurfaceChars();
    const sidekickSystemPromptChars =
      typeof options.sidekickPromptCharsOverride === 'number'
        ? options.sidekickPromptCharsOverride
        : liveSidekick.sidekickSystemPromptChars;
    const toolSchemaCatalogChars = liveSidekick.toolSchemaCatalogChars;

    const combinedRuntimeSurfaceChars =
      repoRulesAndIndexChars +
      sidekickSystemPromptChars +
      toolSchemaCatalogChars +
      ON_DEMAND_TURN_EXPERIENCE_CAP_CHARS;
    const combinedAgyAlwaysOnChars = combinedRuntimeSurfaceChars;

    if (repoRulesAndIndexChars > codexCap) {
      findings.push({
        category: 'budget',
        file: '.agents/rules',
        message: `Always-on rules + INDEX.md exceed Codex ${codexCap}-char hard cap: ${repoRulesAndIndexChars} chars`,
      });
    }
    if (sidekickSystemPromptChars > codexCap) {
      findings.push({
        category: 'budget',
        file: 'server/orchestrator/agentHarness.ts',
        message: `Sidekick base system prompt exceeds Codex ${codexCap}-char hard cap: ${sidekickSystemPromptChars} chars`,
      });
    }
    if (combinedAgyAlwaysOnChars > agyCap) {
      findings.push({
        category: 'budget',
        message: `Combined always-on surfaces (rules+INDEX=${repoRulesAndIndexChars}, sidekickPrompt=${sidekickSystemPromptChars}, toolCatalog=${toolSchemaCatalogChars}, onDemandCap=${ON_DEMAND_TURN_EXPERIENCE_CAP_CHARS}) exceed AGY ${agyCap}-char hard cap: ${combinedAgyAlwaysOnChars} chars`,
      });
    }

    // 2. Experience Store integrity + fingerprint validation
    let experienceFingerprint: string | null = null;
    let totalOnDemandExperienceCardsChars = 0;
    if (fs.existsSync(experiencesDir) || options.requireExperienceStore) {
      try {
        const storeResult = validateExperienceStore(experiencesDir);
        experienceFingerprint = storeResult.fingerprint;
        totalOnDemandExperienceCardsChars = storeResult.summary.domains.reduce(
          (sum, d) => sum + d.cardChars,
          0,
        );
        if (!storeResult.ok) {
          for (const err of storeResult.errors) {
            findings.push({
              category: 'experience_store',
              file: '.agents/experiences',
              message: redactSensitiveDiagnosticText(err),
            });
          }
        }
      } catch (storeErr) {
        const errObj = storeErr as NodeJS.ErrnoException | undefined;
        const errCode = typeof errObj?.code === 'string' && errObj.code ? ` (${errObj.code})` : '';
        const rawMsg = storeErr instanceof Error ? storeErr.message : String(storeErr);
        findings.push({
          category: 'file_read_error',
          file: '.agents/experiences',
          line: 1,
          message: redactSensitiveDiagnosticText(
            `Failed to validate experience store${errCode}: ${rawMsg}`,
          ),
        });
      }
    }

    // 2b. Single-source-of-truth SKILL.md byte-identity check
    const canonicalSkillPath = path.join(repoRoot, 'skills', 'fieldnotes', 'SKILL.md');
    const pluginSkillPath = path.join(repoRoot, 'plugins', 'fieldnotes-skill', 'SKILL.md');
    const claudeSkillPath = path.join(repoRoot, '.claude', 'skills', 'fieldnotes', 'SKILL.md');
    const hasCanonicalSkill = fs.existsSync(canonicalSkillPath);
    const hasPluginSkill = fs.existsSync(pluginSkillPath);
    if (hasCanonicalSkill || hasPluginSkill) {
      if (!hasCanonicalSkill) {
        findings.push({
          category: 'skill_contract',
          file: 'skills/fieldnotes/SKILL.md',
          line: 1,
          message: 'Canonical skills/fieldnotes/SKILL.md is missing while plugins/fieldnotes-skill/SKILL.md exists',
        });
      } else if (!hasPluginSkill) {
        findings.push({
          category: 'skill_contract',
          file: 'plugins/fieldnotes-skill/SKILL.md',
          line: 1,
          message: 'Mirror plugins/fieldnotes-skill/SKILL.md is missing while skills/fieldnotes/SKILL.md exists',
        });
      } else {
        const canonicalBuf = fs.readFileSync(canonicalSkillPath);
        const pluginBuf = fs.readFileSync(pluginSkillPath);
        if (Buffer.compare(canonicalBuf, pluginBuf) !== 0) {
          findings.push({
            category: 'skill_contract',
            file: 'plugins/fieldnotes-skill/SKILL.md',
            line: 1,
            message: 'plugins/fieldnotes-skill/SKILL.md is not byte-identical to canonical skills/fieldnotes/SKILL.md',
          });
        }
        if (fs.existsSync(claudeSkillPath)) {
          const claudeBuf = fs.readFileSync(claudeSkillPath);
          if (Buffer.compare(canonicalBuf, claudeBuf) !== 0) {
            findings.push({
              category: 'skill_contract',
              file: '.claude/skills/fieldnotes/SKILL.md',
              line: 1,
              message: '.claude/skills/fieldnotes/SKILL.md is not byte-identical to canonical skills/fieldnotes/SKILL.md',
            });
          }
        }
      }
    }

    // 3. Walk all matching files (including dot-folders, dotfiles, `_`-prefixed files, and nested `coverage/` dirs)
    const allFiles: string[] = [];
    walkRepoFiles(repoRoot, allFiles, repoRoot, findings);
    allFiles.sort();

    let skillMdCount = 0;
    let scannedUnderscoreFileCount = 0;

    for (const fullPath of allFiles) {
      const relPath = path.relative(repoRoot, fullPath);
      const relPosix = relPath.split(path.sep).join('/');
      const baseName = path.basename(fullPath);

      if (baseName.startsWith('_')) {
        scannedUnderscoreFileCount += 1;
      }

      // Check path-level live secret signatures BEFORE reading file contents so unreadable paths still report safely.
      checkFilePathSecretRules(relPosix, findings);

      let content = '';
      try {
        content = readFileUtf8(fullPath, 'utf8');
      } catch (readErr) {
        const errObj = readErr as NodeJS.ErrnoException | undefined;
        const errCode = typeof errObj?.code === 'string' && errObj.code ? ` (${errObj.code})` : '';
        const rawMsg = readErr instanceof Error ? readErr.message : String(readErr);
        findings.push({
          category: 'file_read_error',
          file: redactSensitiveDiagnosticText(relPosix),
          line: 1,
          message: redactSensitiveDiagnosticText(`Failed to read file${errCode}: ${rawMsg}`),
        });
        continue;
      }

      // 3a. SKILL.md frontmatter stage/triggers contract
      if (baseName === 'SKILL.md') {
        skillMdCount += 1;
        const fm = parseSkillFrontmatterFields(content);
        if (!fm.hasFrontmatter) {
          findings.push({
            category: 'skill_contract',
            file: relPosix,
            line: 1,
            message: 'SKILL.md missing YAML frontmatter block',
          });
        } else {
          if (!fm.name) {
            findings.push({
              category: 'skill_contract',
              file: relPosix,
              line: 1,
              message: 'SKILL.md frontmatter missing `name`',
            });
          }
          if (!fm.description) {
            findings.push({
              category: 'skill_contract',
              file: relPosix,
              line: 1,
              message: 'SKILL.md frontmatter missing `description`',
            });
          }
          if (!fm.stage || !VALID_STAGES.has(fm.stage)) {
            findings.push({
              category: 'skill_contract',
              file: relPosix,
              line: 1,
              message: `SKILL.md frontmatter missing valid \`stage\` (got "${fm.stage || 'empty'}")`,
            });
          }
          if (fm.triggers.length === 0) {
            findings.push({
              category: 'skill_contract',
              file: relPosix,
              line: 1,
              message: 'SKILL.md frontmatter missing non-empty `triggers` list',
            });
          }
        }
      }

      // 3b. GRADER_VERDICT_MARKERS across ALL scanned extensions (incl. `.ts`, `.js`, & `_*`)
      for (const marker of GRADER_VERDICT_MARKERS) {
        const idx = content.indexOf(marker.needle);
        if (idx !== -1) {
          findings.push({
            category: 'grader_marker',
            file: relPosix,
            line: computeLineNumber(content, idx),
            message: `Disallowed verdict leakage marker [${marker.label}] detected`,
          });
        }
      }

      // 3c. Disallowed CLI approval-bypass flag
      const flagIdx = content.indexOf(DANGEROUS_CLI_FLAG);
      if (flagIdx !== -1) {
        findings.push({
          category: 'dangerous_flag',
          file: relPosix,
          line: computeLineNumber(content, flagIdx),
          message: 'Disallowed CLI approval bypass flag detected',
        });
      }

      // 3d. Known original-repo defects (anti-laundering typo & `2/1` count splicing bug)
      const lowerContent = content.toLowerCase();
      const typoIdx = lowerContent.indexOf(ANTI_LAUNDERING_TYPO);
      if (typoIdx !== -1) {
        findings.push({
          category: 'defect_pattern',
          file: relPosix,
          line: computeLineNumber(content, typoIdx),
          message: 'Anti-laundering inverted phrase detected',
        });
      }
      for (const countBug of COUNT_SPLICING_BUGS) {
        const bugIdx = content.indexOf(countBug);
        if (bugIdx !== -1) {
          findings.push({
            category: 'defect_pattern',
            file: relPosix,
            line: computeLineNumber(content, bugIdx),
            message: 'Unclamped quorum denominator bug detected',
          });
        }
      }
      const deadPathIdx = content.indexOf(LEGACY_DEAD_CONTAINER_PATH);
      if (deadPathIdx !== -1) {
        findings.push({
          category: 'defect_pattern',
          file: relPosix,
          line: computeLineNumber(content, deadPathIdx),
          message: 'Legacy dead container path detected',
        });
      }

      // 3e. Banned meta-prompt vocabulary
      if (isMetaPromptSurfaceFile(relPosix)) {
        BANNED_META_WORD_RE.lastIndex = 0;
        const m = BANNED_META_WORD_RE.exec(content);
        if (m) {
          findings.push({
            category: 'banned_meta_word',
            file: relPosix,
            line: computeLineNumber(content, m.index),
            message: `Banned meta-prompt word "${m[0]}" found in governance/skill/harness surface`,
          });
        }
      }
      checkMetaFieldsInContent(content, relPosix, findings);

      // 3f. Live secret signatures in file content (zero file exemptions)
      for (const secretRule of SECRET_RULES) {
        if (secretRule.exemptRelativePaths?.has(relPosix)) continue;
        secretRule.regex.lastIndex = 0;
        const m = secretRule.regex.exec(content);
        if (m) {
          findings.push({
            category: 'secret_leak',
            file: relPosix,
            line: computeLineNumber(content, m.index),
            message: `Potential ${secretRule.label} signature detected ([REDACTED])`,
          });
        }
      }
    }

    const sanitizedFindings = findings.map((f) => ({
      ...f,
      ...(f.file !== undefined ? { file: redactSensitiveDiagnosticText(f.file) } : {}),
      message: redactSensitiveDiagnosticText(f.message),
      ...(f.snippet !== undefined
        ? { snippet: redactSensitiveDiagnosticText(f.snippet) }
        : {}),
    }));

    return {
      ok: sanitizedFindings.length === 0,
      metrics: {
        codexCap,
        codexTargetCap: CODEX_REPO_TARGET_CHAR_CAP,
        agyCap,
        repoRulesChars,
        repoRulesAndIndexChars,
        experienceIndexChars,
        sidekickSystemPromptChars,
        toolSchemaCatalogChars,
        onDemandExperienceCapChars: ON_DEMAND_TURN_EXPERIENCE_CAP_CHARS,
        totalOnDemandExperienceCardsChars,
        combinedAgyAlwaysOnChars,
        combinedRuntimeSurfaceChars,
        skillMdCount,
        scannedFileCount: allFiles.length,
        scannedUnderscoreFileCount,
        experienceFingerprint,
      },
      findings: sanitizedFindings,
    };
  } catch (rawErr) {
    throw createSanitizedHarnessGateError(rawErr);
  }
}

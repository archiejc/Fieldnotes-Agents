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

export const SCANNED_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.md', '.json', '.py']);
const GLOBAL_SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv']);
const ROOT_ARTIFACT_SKIP_DIRS = new Set(['dist', 'dist-cli', 'release', 'build', '.fieldnotes-data', 'test-results', '.pytest_cache', 'coverage', '.tsc-tmp']);
const VALID_STAGES = new Set(['sources', 'ontology', 'studio', 'synthesis', 'design', 'all']);

// Build sensitive patterns from split fragments so this file contains zero literal leaked tokens.
const VERDICT_MARKERS: ReadonlyArray<readonly [string, string]> = [
  ['det_summary', ['deterministic', 'eval', 'summary'].join('_')],
  ['det_result', ['deterministic', 'eval', 'result'].join('_')],
  ['judge_status', ['judge', 'scope', 'and', 'deterministic', 'status'].join('_')],
  ['judge_findings', ['Judge', 'findings', 'on', 'the', 'rendered', 'result'].join(' ')],
  ['passed_count', ['"passed', 'count"'].join('_')],
  ['pass_rate', ['"pass', 'rate"'].join('_')],
  ['test_pass_rate', ['"test', 'pass', 'rate"'].join('_')],
  ['rubrics_json', ['RUB', 'RICS.json'].join('')],
];

const BANNED_META_WORD_RE = new RegExp(
  `\\b(?:${['bench' + 'mark', 'eval' + 'uation', 'grad' + 'er', 'rub' + 'ric', 'sco' + 're'].join('|')})\\b`,
  'gi',
);
const META_FIELD_KEY_RE = new RegExp(
  `(${[['selection', 'lead'].join('_'), 'selectionLead', ['tie', 'breaker'].join('_'), 'tieBreaker', ['post', 'hoc', 'rule'].join('_'), 'postHocRule', ['meta', 'prompt'].join('_'), 'metaPrompt', ['eval', 'prompt'].join('_'), 'evalPrompt'].join('|')})`,
  'i',
);

const DANGEROUS_CLI_FLAG = ['--dangerously', 'bypass', 'approvals', 'and', 'sandbox'].join('-');
const ANTI_LAUNDERING_TYPO = ['merging', 'an', 'edit', 'launders', 'it'].join(' ');
const LEGACY_DEAD_CONTAINER_PATH = ['', 'app', 'applet'].join('/');
const COUNT_SPLICING_BUGS = [['max(k-1,', '2)/k'].join(''), ['max(k - 1,', '2)/k'].join(''), ['max(k-1,', '2) / k'].join('')];

const SECRET_RULES: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: 'Google API key', regex: new RegExp(`${['AI', 'za'].join('')}(?!Sy-test-|Sy-timeout-|Sy-fallback-|SyTestSecretKey_|SyMockGeminiSecretKey_|SyRealFallbackGoogleKey_)[0-9A-Za-z_-]{20,}`, 'g') },
  { label: 'OpenAI/Anthropic token', regex: new RegExp(`(?:${['sk', 'proj'].join('-')}-|${['sk', 'live'].join('-')}-|${['sk', 'ant'].join('-')}-|${['sk', 'svcacct'].join('-')}-)(?!test-token-|env-override-|mock-|dummy-|fixture-)[A-Za-z0-9_-]{16,}`, 'g') },
  { label: 'GitHub PAT', regex: new RegExp(`(?:${['ghp', ''].join('_')}|${['gho', ''].join('_')}|${['ghu', ''].join('_')}|${['github', 'pat', ''].join('_')})[A-Za-z0-9_]{20,}`, 'g') },
  { label: 'AWS Access Key', regex: new RegExp(`${['AK', 'IA'].join('')}[0-9A-Z]{16}`, 'g') },
  { label: 'Private key PEM block', regex: new RegExp(`${['-----BEGIN ', '(?:RSA |EC |OPENSSH )?PRIVATE KEY-----'].join('')}`, 'g') },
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
  return lower.startsWith('.') && lower.indexOf('.', 1) === -1 ? lower : path.extname(lower);
}

export interface BudgetFinding {
  category: 'budget' | 'skill_contract' | 'experience_store' | 'grader_marker' | 'banned_meta_word' | 'dangerous_flag' | 'defect_pattern' | 'secret_leak' | 'file_read_error';
  file?: string; line?: number; column?: number; message: string; snippet?: string;
}

export function createSanitizedHarnessGateError(rawErr: unknown): Error {
  const rawMsg = rawErr instanceof Error ? rawErr.message : String(rawErr ?? 'Unexpected harness gate error');
  const sanitized = new Error(redactSensitiveDiagnosticText(rawMsg));
  sanitized.name = rawErr instanceof Error && rawErr.name ? rawErr.name : 'Error';
  const code = (rawErr as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string' && code) (sanitized as NodeJS.ErrnoException).code = code;
  if (rawErr instanceof Error && typeof rawErr.stack === 'string') sanitized.stack = redactSensitiveDiagnosticText(rawErr.stack);
  else if (typeof sanitized.stack === 'string') sanitized.stack = redactSensitiveDiagnosticText(sanitized.stack);
  delete (sanitized as unknown as Record<string, unknown>).path;
  delete (sanitized as unknown as Record<string, unknown>).dest;
  delete (sanitized as unknown as Record<string, unknown>).cause;
  return sanitized;
}

export interface HarnessBudgetMetrics {
  codexCap: number; codexTargetCap: number; agyCap: number; repoRulesChars: number; repoRulesAndIndexChars: number;
  experienceIndexChars: number; sidekickSystemPromptChars: number; toolSchemaCatalogChars: number;
  onDemandExperienceCapChars: number; totalOnDemandExperienceCardsChars: number; combinedAgyAlwaysOnChars: number;
  combinedRuntimeSurfaceChars: number; skillMdCount: number; scannedFileCount: number; scannedUnderscoreFileCount: number;
  experienceFingerprint: string | null;
}
export interface HarnessBudgetGateReport { ok: boolean; metrics: HarnessBudgetMetrics; findings: BudgetFinding[]; }
export interface HarnessBudgetGateOptions {
  repoRoot?: string; codexCap?: number; agyCap?: number; sidekickPromptCharsOverride?: number;
  requireExperienceStore?: boolean; readFileSyncFn?: (filePath: string, encoding: BufferEncoding) => string;
}

function stripUnquotedYamlComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && raw[i - 1] !== '\\') inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]!))) return raw.slice(0, i).trim();
  }
  return raw.trim();
}

function isEmptyOrNullYamlValue(val: string): boolean {
  const cleaned = val.trim().replace(/^['"]|['"]$/g, '').toLowerCase();
  return !cleaned || ['null', '~', '[]', '{}', 'none', 'undefined'].includes(cleaned);
}

function isInvalidYamlTriggerScalar(val: string): boolean {
  const stripped = stripUnquotedYamlComment(val);
  if (!stripped || isEmptyOrNullYamlValue(stripped)) return true;
  const unquoted = stripped.replace(/^['"]|['"]$/g, '').trim().toLowerCase();
  return !unquoted || unquoted === 'false' || unquoted === 'true' || /^-?\d+(?:\.\d+)?$/.test(unquoted) || isEmptyOrNullYamlValue(unquoted);
}

export function parseSkillFrontmatterFields(markdown: string) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return { hasFrontmatter: false, name: '', description: '', stage: '', triggers: [] as string[], rawFrontmatter: '' };
  const rawFrontmatter = match[1] ?? '';
  let name = '';
  let description = '';
  let stage = '';
  const triggers: string[] = [];
  let inTriggersList = false;

  const pushTrigger = (raw: string) => {
    const cleaned = stripUnquotedYamlComment(raw);
    if (!isInvalidYamlTriggerScalar(cleaned)) {
      const item = cleaned.replace(/^['"]|['"]$/g, '').trim();
      if (item) triggers.push(item);
    }
  };

  for (const rawLine of rawFrontmatter.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (inTriggersList) {
      if (/^[A-Za-z0-9_-]+\s*:/.test(rawLine) && !/^\s/.test(rawLine)) inTriggersList = false;
      else if (/^\s*-\s*(.*)$/.test(rawLine)) {
        pushTrigger(rawLine.replace(/^\s*-\s*/, ''));
        continue;
      } else if (!/^\s+/.test(rawLine)) inTriggersList = false;
      else continue;
    }
    const kv = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1] ?? '';
    const valUncommented = stripUnquotedYamlComment(kv[2] ?? '');
    const val = valUncommented.replace(/^['"]|['"]$/g, '').trim();
    if (key === 'name') name = isEmptyOrNullYamlValue(valUncommented) ? '' : val;
    else if (key === 'description') description = isEmptyOrNullYamlValue(valUncommented) ? '' : val;
    else if (key === 'stage') stage = isEmptyOrNullYamlValue(valUncommented) ? '' : val;
    else if (key === 'triggers') {
      if (valUncommented.startsWith('[') && valUncommented.endsWith(']')) {
        for (const part of valUncommented.slice(1, -1).trim().split(',')) pushTrigger(part);
      } else if (['|', '|-', '>', '>-', ''].includes(valUncommented)) inTriggersList = true;
      else if (!isInvalidYamlTriggerScalar(valUncommented) && val) triggers.push(val);
    }
  }
  return { hasFrontmatter: true, name, description, stage, triggers, rawFrontmatter };
}

function pushFileReadError(findings: BudgetFinding[], file: string, label: string, err: unknown): void {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const codePart = typeof code === 'string' && code ? ` (${code})` : '';
  const msg = err instanceof Error ? err.message : String(err);
  findings.push({
    category: 'file_read_error',
    file: redactSensitiveDiagnosticText(file),
    line: 1,
    message: redactSensitiveDiagnosticText(`${label}${codePart}: ${msg}`),
  });
}

function computeLineNumber(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function scanSecrets(text: string, relPosix: string, findings: BudgetFinding[], isPath: boolean): void {
  for (const rule of SECRET_RULES) {
    rule.regex.lastIndex = 0;
    const hit = rule.regex.exec(text);
    if (!hit) continue;
    findings.push({
      category: 'secret_leak',
      file: redactSensitiveDiagnosticText(relPosix),
      line: isPath ? 1 : computeLineNumber(text, hit.index),
      message: isPath
        ? `Potential ${rule.label} signature detected in file path ([REDACTED])`
        : `Potential ${rule.label} signature detected ([REDACTED])`,
      ...(isPath ? { snippet: redactSensitiveDiagnosticText(relPosix) } : {}),
    });
  }
}

function walkRepoFiles(dirPath: string, results: string[], repoRoot: string, findings: BudgetFinding[]): void {
  const relDir = path.relative(repoRoot, path.resolve(dirPath)).split(path.sep).join('/') || '.';
  let exists = false;
  try {
    exists = fs.existsSync(dirPath);
  } catch (err) {
    if (relDir !== '.') scanSecrets(relDir, relDir, findings, true);
    pushFileReadError(findings, relDir, 'Failed to inspect path', err);
    return;
  }
  if (!exists) return;

  const resolvedDir = path.resolve(dirPath);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
  } catch (err) {
    if (relDir !== '.') scanSecrets(relDir, relDir, findings, true);
    pushFileReadError(findings, relDir, 'Failed to read directory', err);
    return;
  }
  const isAtRoot = resolvedDir === repoRoot;
  for (const entry of entries) {
    if (GLOBAL_SKIP_DIRS.has(entry.name) || (isAtRoot && ROOT_ARTIFACT_SKIP_DIRS.has(entry.name))) continue;
    const fullPath = path.join(resolvedDir, entry.name);
    if (entry.isDirectory()) walkRepoFiles(fullPath, results, repoRoot, findings);
    else if (entry.isFile() && SCANNED_EXTENSIONS.has(extractEffectiveExtension(entry.name))) results.push(fullPath);
  }
}

function isMetaPromptSurfaceFile(relPosix: string): boolean {
  return (
    relPosix === 'SKILL.md' ||
    relPosix.endsWith('/SKILL.md') ||
    (relPosix.startsWith('.agents/') && relPosix.endsWith('.md')) ||
    relPosix === 'server/orchestrator/agentHarness.ts' ||
    relPosix === 'server/agent/skillTools.ts' ||
    (relPosix.startsWith('server/harness/') && !relPosix.includes('__tests__') && relPosix.endsWith('.ts'))
  );
}

async function measureLiveSidekickAndToolSurfaceChars() {
  const [{ buildAgentSystemPrompt }, { defaultSkillRegistry }, { FIELDNOTES_AGENT_TOOLS }] = await Promise.all([
    import('../orchestrator/agentHarness'),
    import('../skills/registry'),
    import('../agent/skillTools'),
  ]);
  const fixture = {
    projectId: 'PROJ-BUDGET-CHECK', projectTitle: 'Budget Gate Fixture', caseDossierTitle: 'Budget Gate Fixture',
    activeStage: 'studio', activeLens: 'default', schemaVersion: 1, ontologyColdStart: false,
    sources: [], slices: [], lenses: [], entityTypes: [], relationTypes: [], canonicalNodes: [],
    relations: [], artifacts: [], latestArtifact: null, messages: [], curationScope: null, auditFindings: [],
  } as unknown as StudioState;
  const prompt = buildAgentSystemPrompt(defaultSkillRegistry, fixture, 'studio', null);
  const catalog = JSON.stringify(FIELDNOTES_AGENT_TOOLS.map((t) => ({ name: t.name, description: t.description, schema: t.jsonSchema })));
  return { sidekickSystemPromptChars: prompt.length, toolSchemaCatalogChars: catalog.length };
}

function checkMetaFieldsInContent(content: string, relPosix: string, findings: BudgetFinding[]): void {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const startLine = lines[i] ?? '';
    const keyMatch = META_FIELD_KEY_RE.exec(startLine);
    if (!keyMatch) continue;
    const baseIndent = startLine.match(/^(\s*)/)?.[1]?.length ?? 0;
    const collected = [startLine];
    if (/[:=]\s*(?:['"`|>{[]|\[|\(|\\$|$)/.test(startLine.trimEnd()) || /[{[(]\s*$/.test(startLine.trimEnd())) {
      const countDepth = (s: string) => (s.match(/[{[(]/g)?.length ?? 0) - (s.match(/[}\])]/g)?.length ?? 0);
      const oddBacktick = (s: string) => (s.match(/`/g)?.length ?? 0) % 2 === 1;
      let braceDepth = countDepth(startLine);
      let inBacktick = oddBacktick(startLine);
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextLine = lines[j] ?? '';
        const trimmed = nextLine.trim();
        if (!inBacktick && braceDepth <= 0) {
          if (trimmed === '' && j > i + 1) break;
          const nextIndent = nextLine.match(/^(\s*)/)?.[1]?.length ?? 0;
          if (trimmed && nextIndent <= baseIndent && /^[A-Za-z0-9_"'[\]]+\s*[:=]/.test(trimmed) && !trimmed.startsWith('+') && !trimmed.startsWith(',')) break;
        }
        collected.push(nextLine);
        if (oddBacktick(nextLine)) inBacktick = !inBacktick;
        braceDepth += countDepth(nextLine);
        if (!inBacktick && braceDepth <= 0 && ['};', '];', '}', ']'].includes(trimmed)) break;
      }
    }
    const hits = collected.join('\n').match(BANNED_META_WORD_RE);
    if (hits?.length) {
      findings.push({
        category: 'banned_meta_word',
        file: relPosix,
        line: i + 1,
        column: (keyMatch.index ?? 0) + 1,
        message: `Banned meta-prompt term (${Array.from(new Set(hits.map((m) => m.toLowerCase()))).join(', ')}) detected in field "${keyMatch[1] ?? 'meta_field'}" ([REDACTED])`,
      });
    }
  }
}

export async function runHarnessBudgetGate(options: HarnessBudgetGateOptions = {}): Promise<HarnessBudgetGateReport> {
  try {
    const repoRoot = path.resolve(options.repoRoot ?? resolvePackageRoot(import.meta.url));
    const codexCap = options.codexCap ?? CODEX_ALWAYS_ON_CHAR_CAP;
    const agyCap = options.agyCap ?? AGY_ALWAYS_ON_CHAR_CAP;
    const readFileUtf8 = options.readFileSyncFn ?? ((fp: string, enc: BufferEncoding) => fs.readFileSync(fp, enc));
    const findings: BudgetFinding[] = [];

    const experiencesDir = path.join(repoRoot, '.agents', 'experiences');
    let repoRulesChars = 0;
    let experienceIndexChars = 0;
    let repoRulesAndIndexChars = 0;
    try {
      const budget = evaluateAlwaysOnRepoBudget({ repoRoot, rulesDir: path.join(repoRoot, '.agents', 'rules'), experiencesDir, codexCap, indexCap: EXPERIENCE_INDEX_CHAR_CAP });
      repoRulesChars = budget.repoRulesChars;
      experienceIndexChars = budget.experienceIndexChars;
      repoRulesAndIndexChars = budget.repoRulesAndIndexChars;
      if (experienceIndexChars > EXPERIENCE_INDEX_CHAR_CAP) {
        findings.push({ category: 'budget', file: '.agents/experiences/INDEX.md', message: `Experience INDEX.md exceeds cap: ${experienceIndexChars} > ${EXPERIENCE_INDEX_CHAR_CAP} chars` });
      }
      for (const v of budget.violations) {
        if (!v.includes('INDEX.md exceeds cap') && !v.includes('Atomic always-on budget gate exceeded') && !v.includes('experience store')) {
          findings.push({ category: 'budget', file: '.agents/rules', message: redactSensitiveDiagnosticText(v) });
        }
      }
    } catch (err) {
      pushFileReadError(findings, '.agents/rules', 'Failed to evaluate always-on repository budget', err);
    }

    const liveSidekick = await measureLiveSidekickAndToolSurfaceChars();
    const sidekickSystemPromptChars = typeof options.sidekickPromptCharsOverride === 'number' ? options.sidekickPromptCharsOverride : liveSidekick.sidekickSystemPromptChars;
    const toolSchemaCatalogChars = liveSidekick.toolSchemaCatalogChars;
    const combinedRuntimeSurfaceChars = repoRulesAndIndexChars + sidekickSystemPromptChars + toolSchemaCatalogChars + ON_DEMAND_TURN_EXPERIENCE_CAP_CHARS;

    if (repoRulesAndIndexChars > codexCap) {
      findings.push({ category: 'budget', file: '.agents/rules', message: `Always-on rules + INDEX.md exceed Codex ${codexCap}-char hard cap: ${repoRulesAndIndexChars} chars` });
    }
    if (sidekickSystemPromptChars > codexCap) {
      findings.push({ category: 'budget', file: 'server/orchestrator/agentHarness.ts', message: `Sidekick base system prompt exceeds Codex ${codexCap}-char hard cap: ${sidekickSystemPromptChars} chars` });
    }
    if (combinedRuntimeSurfaceChars > agyCap) {
      findings.push({
        category: 'budget',
        message: `Combined always-on surfaces (rules+INDEX=${repoRulesAndIndexChars}, sidekickPrompt=${sidekickSystemPromptChars}, toolCatalog=${toolSchemaCatalogChars}, onDemandCap=${ON_DEMAND_TURN_EXPERIENCE_CAP_CHARS}) exceed AGY ${agyCap}-char hard cap: ${combinedRuntimeSurfaceChars} chars`,
      });
    }

    let experienceFingerprint: string | null = null;
    let totalOnDemandExperienceCardsChars = 0;
    if (fs.existsSync(experiencesDir) || options.requireExperienceStore) {
      try {
        const store = validateExperienceStore(experiencesDir);
        experienceFingerprint = store.fingerprint;
        totalOnDemandExperienceCardsChars = store.summary.domains.reduce((sum, d) => sum + d.cardChars, 0);
        if (!store.ok) for (const err of store.errors) findings.push({ category: 'experience_store', file: '.agents/experiences', message: redactSensitiveDiagnosticText(err) });
      } catch (err) {
        pushFileReadError(findings, '.agents/experiences', 'Failed to validate experience store', err);
      }
    }

    // Single-source-of-truth SKILL.md byte-identity check
    const canonicalSkill = path.join(repoRoot, 'skills', 'fieldnotes', 'SKILL.md');
    const pluginSkill = path.join(repoRoot, 'plugins', 'fieldnotes-skill', 'SKILL.md');
    const hasCanonical = fs.existsSync(canonicalSkill);
    const hasPlugin = fs.existsSync(pluginSkill);
    if (hasCanonical || hasPlugin) {
      if (!hasCanonical) findings.push({ category: 'skill_contract', file: 'skills/fieldnotes/SKILL.md', line: 1, message: 'Canonical skills/fieldnotes/SKILL.md is missing while plugins/fieldnotes-skill/SKILL.md exists' });
      else if (!hasPlugin) findings.push({ category: 'skill_contract', file: 'plugins/fieldnotes-skill/SKILL.md', line: 1, message: 'Mirror plugins/fieldnotes-skill/SKILL.md is missing while skills/fieldnotes/SKILL.md exists' });
      else {
        const canonicalBuf = fs.readFileSync(canonicalSkill);
        for (const mirrorRel of ['plugins/fieldnotes-skill/SKILL.md', '.claude/skills/fieldnotes/SKILL.md']) {
          const mirrorPath = path.join(repoRoot, mirrorRel);
          if (fs.existsSync(mirrorPath) && Buffer.compare(canonicalBuf, fs.readFileSync(mirrorPath)) !== 0) {
            findings.push({ category: 'skill_contract', file: mirrorRel, line: 1, message: `${mirrorRel} is not byte-identical to canonical skills/fieldnotes/SKILL.md` });
          }
        }
      }
    }

    const allFiles: string[] = [];
    walkRepoFiles(repoRoot, allFiles, repoRoot, findings);
    allFiles.sort();

    let skillMdCount = 0;
    let scannedUnderscoreFileCount = 0;
    for (const fullPath of allFiles) {
      const relPosix = path.relative(repoRoot, fullPath).split(path.sep).join('/');
      const baseName = path.basename(fullPath);
      if (baseName.startsWith('_')) scannedUnderscoreFileCount += 1;
      scanSecrets(relPosix, relPosix, findings, true);

      let content: string;
      try {
        content = readFileUtf8(fullPath, 'utf8');
      } catch (err) {
        pushFileReadError(findings, relPosix, 'Failed to read file', err);
        continue;
      }

      if (baseName === 'SKILL.md') {
        skillMdCount += 1;
        const fm = parseSkillFrontmatterFields(content);
        if (!fm.hasFrontmatter) findings.push({ category: 'skill_contract', file: relPosix, line: 1, message: 'SKILL.md missing YAML frontmatter block' });
        else {
          if (!fm.name) findings.push({ category: 'skill_contract', file: relPosix, line: 1, message: 'SKILL.md frontmatter missing `name`' });
          if (!fm.description) findings.push({ category: 'skill_contract', file: relPosix, line: 1, message: 'SKILL.md frontmatter missing `description`' });
          if (!fm.stage || !VALID_STAGES.has(fm.stage)) findings.push({ category: 'skill_contract', file: relPosix, line: 1, message: `SKILL.md frontmatter missing valid \`stage\` (got "${fm.stage || 'empty'}")` });
          if (fm.triggers.length === 0) findings.push({ category: 'skill_contract', file: relPosix, line: 1, message: 'SKILL.md frontmatter missing non-empty `triggers` list' });
        }
      }

      for (const [label, needle] of VERDICT_MARKERS) {
        const idx = content.indexOf(needle);
        if (idx !== -1) findings.push({ category: 'grader_marker', file: relPosix, line: computeLineNumber(content, idx), message: `Disallowed verdict leakage marker [${label}] detected` });
      }
      const lowerContent = content.toLowerCase();
      const literalChecks: ReadonlyArray<readonly [BudgetFinding['category'], string, string, string]> = [
        ['dangerous_flag', content, DANGEROUS_CLI_FLAG, 'Disallowed CLI approval bypass flag detected'],
        ['defect_pattern', lowerContent, ANTI_LAUNDERING_TYPO, 'Anti-laundering inverted phrase detected'],
        ['defect_pattern', content, LEGACY_DEAD_CONTAINER_PATH, 'Legacy dead container path detected'],
        ...COUNT_SPLICING_BUGS.map((bug) => ['defect_pattern', content, bug, 'Unclamped quorum denominator bug detected'] as const),
      ];
      for (const [category, hay, needle, message] of literalChecks) {
        const idx = hay.indexOf(needle);
        if (idx !== -1) findings.push({ category, file: relPosix, line: computeLineNumber(hay, idx), message });
      }
      if (isMetaPromptSurfaceFile(relPosix)) {
        BANNED_META_WORD_RE.lastIndex = 0;
        const m = BANNED_META_WORD_RE.exec(content);
        if (m) findings.push({ category: 'banned_meta_word', file: relPosix, line: computeLineNumber(content, m.index), message: `Banned meta-prompt word "${m[0]}" found in governance/skill/harness surface` });
      }
      checkMetaFieldsInContent(content, relPosix, findings);
      scanSecrets(content, relPosix, findings, false);
    }

  const sanitizedFindings = findings.map((f) => ({
    ...f,
    ...(f.file !== undefined ? { file: redactSensitiveDiagnosticText(f.file) } : {}),
    message: redactSensitiveDiagnosticText(f.message),
    ...(f.snippet !== undefined ? { snippet: redactSensitiveDiagnosticText(f.snippet) } : {}),
  }));

  return {
    ok: sanitizedFindings.length === 0,
    metrics: {
      codexCap, codexTargetCap: CODEX_REPO_TARGET_CHAR_CAP, agyCap, repoRulesChars, repoRulesAndIndexChars,
      experienceIndexChars, sidekickSystemPromptChars, toolSchemaCatalogChars,
      onDemandExperienceCapChars: ON_DEMAND_TURN_EXPERIENCE_CAP_CHARS, totalOnDemandExperienceCardsChars,
      combinedAgyAlwaysOnChars: combinedRuntimeSurfaceChars, combinedRuntimeSurfaceChars,
      skillMdCount, scannedFileCount: allFiles.length, scannedUnderscoreFileCount, experienceFingerprint,
    },
    findings: sanitizedFindings,
  };
  } catch (rawErr) {
    throw createSanitizedHarnessGateError(rawErr);
  }
}

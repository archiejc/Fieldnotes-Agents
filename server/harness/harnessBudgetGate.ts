import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StudioState } from '../../src/domain/apiTypes';
import { validateExperienceStore } from './experienceStore';

export const CODEX_ALWAYS_ON_CHAR_CAP = 8_000;
export const AGY_ALWAYS_ON_CHAR_CAP = 24_000;
export const EXPERIENCE_INDEX_CHAR_CAP = 2_000;

export const SCANNED_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.md',
  '.json',
  '.py',
]);

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.fieldnotes-data',
  'test-results',
  '.pytest_cache',
  'coverage',
  '__pycache__',
  '.venv',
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
  `(?:${[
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
    regex: new RegExp(`${['AI', 'za'].join('')}[0-9A-Za-z_-]{35}`, 'g'),
    exemptRelativePaths: new Set(['firebase-applet-config.json']),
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

export interface BudgetFinding {
  category:
    | 'budget'
    | 'skill_contract'
    | 'experience_store'
    | 'grader_marker'
    | 'banned_meta_word'
    | 'dangerous_flag'
    | 'defect_pattern'
    | 'secret_leak';
  file?: string;
  line?: number;
  message: string;
}

export interface HarnessBudgetMetrics {
  codexCap: number;
  agyCap: number;
  repoRulesAndIndexChars: number;
  experienceIndexChars: number;
  sidekickSystemPromptChars: number;
  combinedAgyAlwaysOnChars: number;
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
}

const VALID_STAGES = new Set([
  'sources',
  'ontology',
  'studio',
  'synthesis',
  'design',
  'all',
]);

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
    const line = lines[i] ?? '';
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (inTriggersList) {
      if (trimmed.startsWith('- ')) {
        const item = trimmed.slice(2).trim().replace(/^['"]|['"]$/g, '');
        if (item) triggers.push(item);
        continue;
      }
      if (/^[A-Za-z0-9_-]+\s*:/.test(trimmed)) {
        inTriggersList = false;
      } else {
        continue;
      }
    }

    const kv = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1] ?? '';
    const val = (kv[2] ?? '').trim().replace(/^['"]|['"]$/g, '');

    if (key === 'name') name = val;
    else if (key === 'description') description = val;
    else if (key === 'stage') stage = val;
    else if (key === 'triggers') {
      if (val.startsWith('[') && val.endsWith(']')) {
        const inner = val.slice(1, -1);
        for (const part of inner.split(',')) {
          const cleaned = part.trim().replace(/^['"]|['"]$/g, '');
          if (cleaned) triggers.push(cleaned);
        }
      } else if (val) {
        triggers.push(val);
      } else {
        inTriggersList = true;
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

function walkRepoFiles(dirPath: string, results: string[]): void {
  if (!fs.existsSync(dirPath)) return;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkRepoFiles(fullPath, results);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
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
  if (relPosix.startsWith('.agents/rules/') && relPosix.endsWith('.md')) return true;
  if (relPosix.startsWith('.agents/experiences/') && relPosix.endsWith('.md')) return true;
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

async function measureLiveSidekickPromptChars(): Promise<number> {
  const [{ buildAgentSystemPrompt }, { defaultSkillRegistry }] = await Promise.all([
    import('../orchestrator/agentHarness'),
    import('../skills/registry'),
  ]);
  const prompt = buildAgentSystemPrompt(
    defaultSkillRegistry,
    createBudgetCheckWorkspaceFixture(),
    'studio',
    null,
  );
  return prompt.length;
}

function checkMetaFieldsInContent(
  content: string,
  relPosix: string,
  findings: BudgetFinding[],
): void {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (!META_FIELD_KEY_RE.test(line)) continue;
    // Collect this line plus up to 8 continuation lines inside the same literal/object/block
    const block = lines.slice(i, Math.min(lines.length, i + 9)).join('\n');
    const blockPreview = lines
      .slice(i, Math.min(lines.length, i + 4))
      .join(' ')
      .trim();
    const match = blockPreview.match(BANNED_META_WORD_RE);
    if (match && match.length > 0) {
      findings.push({
        category: 'banned_meta_word',
        file: relPosix,
        line: i + 1,
        message: `Banned meta-prompt term (${Array.from(new Set(match)).join(', ')}) found inside meta/selection field (${block.slice(0, 80).replace(/\s+/g, ' ')})`,
      });
    } else {
      const multilineMatch = block.match(BANNED_META_WORD_RE);
      // Only flag continuation lines if the block starts a string literal or YAML scalar right after the key
      if (
        multilineMatch &&
        multilineMatch.length > 0 &&
        /[:=]\s*(?:['"`|>{[]|$)/.test(line)
      ) {
        findings.push({
          category: 'banned_meta_word',
          file: relPosix,
          line: i + 1,
          message: `Banned meta-prompt term (${Array.from(new Set(multilineMatch)).join(', ')}) found inside multi-line meta/selection field`,
        });
      }
    }
  }
}

export async function runHarnessBudgetGate(
  options: HarnessBudgetGateOptions = {},
): Promise<HarnessBudgetGateReport> {
  const defaultRoot = path.resolve(
    fileURLToPath(new URL('../..', import.meta.url)),
  );
  const repoRoot = path.resolve(options.repoRoot ?? defaultRoot);
  const codexCap = options.codexCap ?? CODEX_ALWAYS_ON_CHAR_CAP;
  const agyCap = options.agyCap ?? AGY_ALWAYS_ON_CHAR_CAP;
  const findings: BudgetFinding[] = [];

  // 1. Always-on character budgets
  let repoRulesAndIndexChars = 0;
  let experienceIndexChars = 0;

  const rulesDir = path.join(repoRoot, '.agents', 'rules');
  if (fs.existsSync(rulesDir)) {
    for (const file of fs.readdirSync(rulesDir).sort()) {
      if (!file.endsWith('.md')) continue;
      const fullPath = path.join(rulesDir, file);
      if (fs.statSync(fullPath).isFile()) {
        repoRulesAndIndexChars += fs.readFileSync(fullPath, 'utf8').length;
      }
    }
  }

  for (const rootAlwaysOn of ['AGENTS.md', 'CLAUDE.md']) {
    const p = path.join(repoRoot, rootAlwaysOn);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) {
      repoRulesAndIndexChars += fs.readFileSync(p, 'utf8').length;
    }
  }

  const indexPath = path.join(repoRoot, '.agents', 'experiences', 'INDEX.md');
  if (fs.existsSync(indexPath) && fs.statSync(indexPath).isFile()) {
    experienceIndexChars = fs.readFileSync(indexPath, 'utf8').length;
    repoRulesAndIndexChars += experienceIndexChars;
    if (experienceIndexChars > EXPERIENCE_INDEX_CHAR_CAP) {
      findings.push({
        category: 'budget',
        file: '.agents/experiences/INDEX.md',
        message: `Experience INDEX.md exceeds cap: ${experienceIndexChars} > ${EXPERIENCE_INDEX_CHAR_CAP} chars`,
      });
    }
  }

  const sidekickSystemPromptChars =
    typeof options.sidekickPromptCharsOverride === 'number'
      ? options.sidekickPromptCharsOverride
      : await measureLiveSidekickPromptChars();

  const combinedAgyAlwaysOnChars =
    repoRulesAndIndexChars + sidekickSystemPromptChars;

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
      message: `Combined always-on surfaces exceed AGY ${agyCap}-char hard cap: ${combinedAgyAlwaysOnChars} chars`,
    });
  }

  // 2. Experience Store integrity + fingerprint validation
  const experiencesDir = path.join(repoRoot, '.agents', 'experiences');
  let experienceFingerprint: string | null = null;
  if (fs.existsSync(experiencesDir) || options.requireExperienceStore) {
    const storeResult = validateExperienceStore(experiencesDir);
    experienceFingerprint = storeResult.fingerprint;
    if (!storeResult.ok) {
      for (const err of storeResult.errors) {
        findings.push({
          category: 'experience_store',
          file: '.agents/experiences',
          message: err,
        });
      }
    }
  }

  // 3. Walk all matching files (including dot-folders & `_`-prefixed files!)
  const allFiles: string[] = [];
  walkRepoFiles(repoRoot, allFiles);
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

    const content = fs.readFileSync(fullPath, 'utf8');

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

    // 3b. GRADER_VERDICT_MARKERS across ALL scanned extensions (incl. `.ts` & `_*`)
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

    // 3e. Banned meta-prompt vocabulary
    //     1) Every meta-prompt surface file (SKILL.md, rules, experiences, harness prompts)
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
    //     2) Every selection/meta field across ALL `.ts/.tsx/.md/.json/.py` (incl. `_*.py`, `_*.ts`)
    checkMetaFieldsInContent(content, relPosix, findings);

    // 3f. Live secret signatures (exempting only baseline `firebase-applet-config.json`)
    for (const secretRule of SECRET_RULES) {
      if (secretRule.exemptRelativePaths?.has(relPosix)) continue;
      secretRule.regex.lastIndex = 0;
      const m = secretRule.regex.exec(content);
      if (m) {
        findings.push({
          category: 'secret_leak',
          file: relPosix,
          line: computeLineNumber(content, m.index),
          message: `Potential ${secretRule.label} signature detected`,
        });
      }
    }
  }

  return {
    ok: findings.length === 0,
    metrics: {
      codexCap,
      agyCap,
      repoRulesAndIndexChars,
      experienceIndexChars,
      sidekickSystemPromptChars,
      combinedAgyAlwaysOnChars,
      skillMdCount,
      scannedFileCount: allFiles.length,
      scannedUnderscoreFileCount,
      experienceFingerprint,
    },
    findings,
  };
}

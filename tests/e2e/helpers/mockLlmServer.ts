import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  EntityColorKey,
  SourceModality,
  UserGraphOverrideKind,
} from './wireTypes';

export interface MockLlmMode {
  structuredTier: 'normal' | 'force_tier2' | 'force_tier3';
  simulateErrorStatus: number | null;
  simulateErrorCount: number | null;
  injectHallucinatedCitations: boolean;
  rejectDimensionsParam: boolean;
  fixedEmbeddingDims: number | null;
  latencyMs: number;
}

export interface MockLlmRecordedRequest {
  id: string;
  timestamp: string;
  method: string;
  path: string;
  kind:
    | 'models'
    | 'chat_completions'
    | 'embeddings'
    | 'gemini_generate'
    | 'gemini_embed'
    | 'codex_synthesize';
  source: 'http' | 'codex_cli';
  model: string | null;
  schemaName: string | null;
  responseFormatType: string | null;
  stream: boolean;
  dimensionsParam: number | null;
  promptSnippet: string;
  statusCode: number;
}

export interface MockLlmServerHandle {
  readonly port: number;
  readonly origin: string;
  /** OpenAI-compatible base URL: http://127.0.0.1:<port>/v1 */
  readonly baseUrl: string;
  getMode(): MockLlmMode;
  setMode(patch: Partial<MockLlmMode>): MockLlmMode;
  resetMode(): MockLlmMode;
  getRequests(): MockLlmRecordedRequest[];
  clearRequests(): void;
  resetAll(): void;
  synthesizeDirect(input: {
    schemaName?: string | null;
    schema?: Record<string, unknown> | null;
    promptText: string;
    attachments?: Array<{ mimeType?: string; filename?: string }>;
  }): unknown;
  close(): Promise<void>;
}

const DEFAULT_MODE: MockLlmMode = {
  structuredTier: 'normal',
  simulateErrorStatus: null,
  simulateErrorCount: null,
  injectHallucinatedCitations: false,
  rejectDimensionsParam: false,
  fixedEmbeddingDims: null,
  latencyMs: 0,
};

// ============================================================================
// MRL-Safe 16-Topic Orthogonal Subspace + Lexical Residual Embeddings
// ============================================================================

interface TopicDefinition {
  name: string;
  patterns: RegExp[];
}

const SEMANTIC_TOPICS: readonly TopicDefinition[] = [
  {
    name: 'hardware_electrical',
    patterns: [
      /\b(relay|contactor|breaker|cabinet|luminaire|lamp|pole|driver|voltage|wiring|oxidat|hardware|electrical|grid|power|r-?04|b14)\b/i,
      /(配电|继电器|触点|氧化|路灯|灯杆|硬件|电压|断路器|线路|驱动器|柜)/,
    ],
  },
  {
    name: 'pedestrian_mobility',
    patterns: [
      /\b(pedestrian|detour|alley|corridor|walk|footfall|commuter|mobility|street|route|avoid|threshold|south\s+street|east\s+alley)\b/i,
      /(东巷|南街|行人|绕行|步行|夜行|人流|街道|走廊|避开|通行)/,
    ],
  },
  {
    name: 'audit_contradiction',
    patterns: [
      /\b(work\s*order|wo-?612|ticket|closure|closed|claim|contradict|discrepanc|audit|mismatch|untested|blackout|outage|darkness)\b/i,
      /(工单|结案|矛盾|冲突|审计|核查|停电|熄灭|未亮|黑暗|记录)/,
    ],
  },
  {
    name: 'acoustic_audio',
    patterns: [
      /\b(audio|voice|acoustic|click|chatter|hum|sound|recording|patrol|memo|hz|decibel|waveform)\b/i,
      /(音频|录音|异响|咔嗒|声音|巡查|语音|声学|频率)/,
    ],
  },
  {
    name: 'visual_camera',
    patterns: [
      /\b(photo|image|camera|bbox|region|keyframe|footage|frame|glare|lens|crop|visual|video)\b/i,
      /(照片|图像|监控|视频|关键帧|画面|框选|视觉|拍摄)/,
    ],
  },
  {
    name: 'clinical_healthcare',
    patterns: [
      /\b(clinical|patient|triage|hospital|ward|nurse|vitals|dosage|handoff|symptom|chart|icu|emergency)\b/i,
      /(临床|患者|医院|病房|分诊|护理|交班|生命体征|剂量|急诊)/,
    ],
  },
  {
    name: 'public_transit',
    patterns: [
      /\b(transit|bus|headway|dispatch|depot|timetable|platform|boarding|shuttle|ridership)\b/i,
      /(公交|发车|班次|站台|调度|客流|地铁|换乘)/,
    ],
  },
  {
    name: 'watershed_ecology',
    patterns: [
      /\b(watershed|river|turbidity|runoff|estuary|dissolved|riparian|wetland|sediment|hydrolog)\b/i,
      /(流域|河道|浊度|径流|湿地|生态|水质|沉积物)/,
    ],
  },
  {
    name: 'coldchain_logistics',
    patterns: [
      /\b(cold\s*chain|reefer|pallet|warehouse|vaccine|excursion|thermostat|shipment|manifest|dock)\b/i,
      /(冷链|温控|仓库|疫苗|货运|托盘|冷藏|物流)/,
    ],
  },
  {
    name: 'software_reliability',
    patterns: [
      /\b(latency|microservice|timeout|queue|pod|incident|sre|rollback|deadlock|replica|telemetry)\b/i,
      /(延迟|微服务|超时|队列|服务崩溃|回滚|死锁|监控指标)/,
    ],
  },
  {
    name: 'education_classroom',
    patterns: [
      /\b(classroom|student|curriculum|pedagog|rubric|lesson|teacher|seminar|assessment)\b/i,
      /(课堂|学生|课程|教学|教案|评估|教师)/,
    ],
  },
  {
    name: 'legal_regulatory',
    patterns: [
      /\b(statute|clause|compliance|ordinance|liability|deposition|contract|covenant|subpoena)\b/i,
      /(法规|条款|合规|责任|合同|证词|条例)/,
    ],
  },
  {
    name: 'battery_materials',
    patterns: [
      /\b(battery|cathode|anode|electrolyte|impedance|cycling|dendrite|cell|coulombic|lithium)\b/i,
      /(电池|正极|负极|电解液|阻抗|循环|锂|枝晶)/,
    ],
  },
  {
    name: 'archaeology_heritage',
    patterns: [
      /\b(excavat|stratigraph|trench|ceramic|sherd|radiocarbon|hearth|artifact|masonry)\b/i,
      /(考古|地层|探方|陶片|碳十四|遗迹|石砌)/,
    ],
  },
  {
    name: 'agriculture_soil',
    patterns: [
      /\b(orchard|irrigation|canopy|moisture|agronom|cultivar|fertilizer|harvest|drought)\b/i,
      /(果园|灌溉|冠层|土壤水分|农艺|施肥|干旱)/,
    ],
  },
  {
    name: 'financial_market',
    patterns: [
      /\b(liquidity|clearing|margin|orderbook|settlement|spread|counterparty|collateral)\b/i,
      /(流动性|清算|保证金|订单簿|结算|利差|抵押品)/,
    ],
  },
] as const;

function l2NormalizeInPlace(vec: number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    sumSq += vec[i] * vec[i];
  }
  if (sumSq > 1e-12) {
    const inv = 1 / Math.sqrt(sumSq);
    for (let i = 0; i < vec.length; i++) {
      vec[i] = Number((vec[i] * inv).toFixed(7));
    }
  }
  return vec;
}

export function normalizeVectorTo768(vec: readonly number[]): number[] {
  const out = new Array<number>(768).fill(0);
  const limit = Math.min(768, vec.length);
  for (let i = 0; i < limit; i++) {
    out[i] = vec[i];
  }
  return l2NormalizeInPlace(out);
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA <= 1e-12 || normB <= 1e-12) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function stemToken(token: string): string {
  let t = token.toLowerCase();
  if (t.length > 5 && t.endsWith('ing')) t = t.slice(0, -3);
  else if (t.length > 4 && t.endsWith('ed')) t = t.slice(0, -2);
  else if (t.length > 4 && t.endsWith('es')) t = t.slice(0, -2);
  else if (t.length > 3 && t.endsWith('s')) t = t.slice(0, -1);
  return t;
}

export function computeTopicSensitiveEmbedding(
  rawText: string,
  dims = 768,
): number[] {
  const safeDims = Math.max(64, Math.floor(dims));
  const text = (rawText || 'empty').trim();

  // Indices 0..319: 16 mutually orthogonal 20-dimensional semantic topic subspaces
  const topicCap = Math.min(safeDims, 320);
  const topicVec = new Array<number>(safeDims).fill(0);
  let matchedTopics = 0;

  for (let t = 0; t < SEMANTIC_TOPICS.length; t++) {
    const startIdx = t * 20;
    if (startIdx + 20 > topicCap) break;
    const topic = SEMANTIC_TOPICS[t];
    let hitWeight = 0;
    for (const rx of topic.patterns) {
      const matches = text.match(new RegExp(rx.source, rx.flags.includes('g') ? rx.flags : `${rx.flags}g`));
      if (matches && matches.length > 0) {
        hitWeight += 1 + Math.min(2, (matches.length - 1) * 0.25);
      }
    }
    if (hitWeight > 0) {
      matchedTopics += 1;
      for (let k = 0; k < 20; k++) {
        const sign = ((t * 31 + k * 17) & 1) === 0 ? 1 : -1;
        const mag = 0.75 + (((t * 13 + k * 7) % 5) * 0.1);
        topicVec[startIdx + k] = sign * mag * hitWeight;
      }
    }
  }

  // Indices 320..min(dims,384)-1: SHA-256 lexical residual so MRL prefix [0..383] holds 100% energy
  const lexStart = Math.min(safeDims, 320);
  const lexEnd = Math.min(safeDims, 384);
  const lexSpan = Math.max(1, lexEnd - lexStart);
  const lexVec = new Array<number>(safeDims).fill(0);

  const latinTokens = text.toLowerCase().match(/[a-z0-9#_-]{2,}/g) ?? [];
  const cjkChars = text.match(/[\u4e00-\u9fff]/g) ?? [];
  const features: string[] = latinTokens.map(stemToken);
  for (let i = 0; i < cjkChars.length; i++) {
    features.push(cjkChars[i]);
    if (i + 1 < cjkChars.length) {
      features.push(cjkChars[i] + cjkChars[i + 1]);
    }
  }
  if (features.length === 0) {
    features.push(text.toLowerCase() || 'empty');
  }

  for (const feat of features) {
    const digest = crypto.createHash('sha256').update(feat).digest();
    for (let h = 0; h < 4; h++) {
      const offset = digest[h * 2] % lexSpan;
      const sign = (digest[h * 2 + 1] & 1) === 0 ? 1 : -1;
      const targetIdx = (lexEnd > lexStart ? lexStart : 0) + offset;
      if (targetIdx < safeDims) {
        lexVec[targetIdx] += sign * (1.0 - h * 0.15);
      }
    }
  }

  l2NormalizeInPlace(topicVec);
  l2NormalizeInPlace(lexVec);

  const combined = new Array<number>(safeDims).fill(0);
  const topicWeight = matchedTopics > 0 ? 0.96 : 0.0;
  const lexWeight = matchedTopics > 0 ? 0.28 : 1.0;

  for (let i = 0; i < safeDims; i++) {
    combined[i] = topicVec[i] * topicWeight + lexVec[i] * lexWeight;
  }
  return l2NormalizeInPlace(combined);
}

// ============================================================================
// Layer 1: Prompt Context & ID Roster Extractor
// ============================================================================

interface NamedEntityRef {
  id: string;
  name: string;
}

interface PromptContext {
  fullText: string;
  userPromptTail: string;
  researcherDirective: string | null;
  modality: SourceModality;
  sliceIds: string[];
  sourceIds: string[];
  anchorIds: string[];
  entityTypeIds: string[];
  relationTypeIds: string[];
  nodeIds: string[];
  edgeIds: string[];
  themeSlugs: string[];
  namedNodes: NamedEntityRef[];
  namedEntityTypes: NamedEntityRef[];
  explicitZeroGraph: boolean;
  zeroMatchRequested: boolean;
  injectHallucination: boolean;
  primaryKeyword: string;
}

function uniqueOrdered(matches: Iterable<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of matches) {
    const trimmed = m.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function extractRegexMatches(text: string, regex: RegExp): string[] {
  const matches = text.match(regex) ?? [];
  return uniqueOrdered(matches);
}

function detectModalityFromContext(
  text: string,
  attachments: Array<{ mimeType?: string; filename?: string }>,
): SourceModality {
  for (const att of attachments) {
    const mime = (att.mimeType ?? '').toLowerCase();
    const fname = (att.filename ?? '').toLowerCase();
    if (mime.includes('pdf') || fname.endsWith('.pdf')) return 'document';
    if (mime.startsWith('audio/') || /\.(wav|mp3|m4a|ogg)$/.test(fname)) return 'audio';
    if (mime.startsWith('image/') || /\.(png|jpe?g|webp)$/.test(fname)) return 'image';
    if (mime.startsWith('video/') || /\.(mp4|webm|mov)$/.test(fname)) return 'video';
  }
  const explicitModHeader = /^[ \t]*Modality\s*:\s*(document|audio|image|video)\b/im.exec(text);
  if (explicitModHeader) {
    return explicitModHeader[1].toLowerCase() as SourceModality;
  }
  if (/data:application\/pdf/i.test(text) || /\.pdf\b/i.test(text)) return 'document';
  if (/data:audio\//i.test(text) || /\bmodality["'\s:=]+audio\b/i.test(text) || /\.(wav|mp3)\b/i.test(text)) {
    return 'audio';
  }
  if (/data:video\//i.test(text) || /\bmodality["'\s:=]+video\b/i.test(text) || /\.mp4\b/i.test(text)) {
    return 'video';
  }
  if (/data:image\//i.test(text) || /\bmodality["'\s:=]+image\b/i.test(text) || /\.(png|jpe?g)\b/i.test(text)) {
    return 'image';
  }
  return 'document';
}

function extractNamedPairs(text: string, idPrefixPattern: string): NamedEntityRef[] {
  const pairs: NamedEntityRef[] = [];
  const seen = new Set<string>();

  // Pattern 1: JSON-like `"id": "node-xyz", ... "canonicalName"|"name": "Foo Bar"`
  const jsonPairRx = new RegExp(
    `"id"\\s*:\\s*"(${idPrefixPattern})"[^\\n{}]{0,180}?"(?:canonicalName|name|label)"\\s*:\\s*"([^"]+)"`,
    'gi',
  );
  let m: RegExpExecArray | null;
  while ((m = jsonPairRx.exec(text)) !== null) {
    if (!seen.has(m[1])) {
      seen.add(m[1]);
      pairs.push({ id: m[1], name: m[2].trim() });
    }
  }

  // Pattern 2: Bracketed roster `- [node-east-alley] "East Alley Junction"` or `- [ET-ASSET] GridAsset:`
  const bracketQuotedRx = new RegExp(
    `\\[(${idPrefixPattern})\\]\\s*(?:"([^"\\n]+)"|([A-Za-z0-9#\\u4e00-\\u9fff][A-Za-z0-9#_\\s\\u4e00-\\u9fff-]{1,42}?)(?=\\s*[:(\\n]))`,
    'g',
  );
  while ((m = bracketQuotedRx.exec(text)) !== null) {
    const label = (m[2] || m[3] || '').trim();
    if (label && !seen.has(m[1])) {
      seen.add(m[1]);
      pairs.push({ id: m[1], name: label });
    }
  }

  // Pattern 3: Colon-quoted `ET-ASSET:"GridAsset"`
  const colonQuotedRx = new RegExp(
    `\\b(${idPrefixPattern})(?![A-Za-z0-9_-])\\s*:\\s*"([^"\\n]+)"`,
    'g',
  );
  while ((m = colonQuotedRx.exec(text)) !== null) {
    if (!seen.has(m[1])) {
      seen.add(m[1]);
      pairs.push({ id: m[1], name: m[2].trim() });
    }
  }

  // Pattern 4: Bullet/roster lines like `- node-east-alley: East Alley Junction` or `node-lin (Resident Lin)`
  const linePairRx = new RegExp(
    `\\b(${idPrefixPattern})(?![A-Za-z0-9_-])\\s*(?:[:—–]|\\s+-\\s+|\\()\\s*([A-Za-z0-9#\\u4e00-\\u9fff][^\\n()\\[\\]{}",|=]{1,48})`,
    'g',
  );
  while ((m = linePairRx.exec(text)) !== null) {
    if (!seen.has(m[1])) {
      seen.add(m[1]);
      pairs.push({ id: m[1], name: m[2].trim() });
    }
  }

  return pairs;
}

const BOILERPLATE_KEYWORD_STOP_RX =
  /^(?:Stage(?:\s+\d+)?|Focus(?:ed)?(?:\s+Empirical)?(?:\s+Slices)?|Filter(?:\s+Query)?|Create|Generate|Synthesize|Rewrite|Section|Merge|Rename|Retype|Delete|Promote|Output|Schema|System|User|JSON|Source(?:\s+Title)?|Filename|Modality|MIME(?:\s+Type)?|Measured(?:\s+Audio)?|Page(?:\s+\d+)?|Clause|Table|Formula|Induce|Research(?:\s+Lenses)?|Candidate(?:\s+Lenses)?|Existing(?:\s+Shared)?|Shared(?:\s+Entity|\s+Relation)?|Target(?:\s+Entity|\s+Relation)?|Available(?:\s+Active|\s+Project|\s+Staged)?|Surviving(?:\s+Canonical)?|Governed(?:\s+Active|\s+Canonical)?|Active(?:\s+Subgraph|\s+Sources|\s+Nodes|\s+Edges)?|Parent(?:\s+Deliverable)?|Extraction(?:\s+Mode)?|Project|Distinct(?:\s+Slice)?|Grounded(?:\s+analysis)?|Skill|Nodes|Edges|Slices|Relations|Instruction|Command)$/i;

function isCleanKeywordCandidate(candidate: string): boolean {
  const clean = candidate.trim();
  if (clean.length < 2 || clean.length > 44) return false;
  if (/[=|{}[\]]/.test(clean)) return false;
  if (/\b(?:label|slug|modality|sourceId|Grounded analysis|__E2E_)\b/i.test(clean)) return false;
  if (BOILERPLATE_KEYWORD_STOP_RX.test(clean)) return false;
  return true;
}

function extractPrimaryKeyword(
  fullText: string,
  researcherDirective: string | null,
  userTail: string,
): string {
  const sourceTitleMatch = /^[ \t]*Source Title\s*:\s*([^\n]+)$/im.exec(fullText);
  const sourceTitleClean = sourceTitleMatch
    ? sourceTitleMatch[1]
        .replace(/\.[a-z0-9]{2,5}$/i, '')
        .replace(/[_-]+/g, ' ')
        .trim()
    : null;

  const primarySearchPool = [
    researcherDirective ?? '',
    sourceTitleClean ?? '',
    userTail,
  ]
    .filter(Boolean)
    .join('\n');

  // Strip structured key="value" attribute lines & relation roster lines before scanning quotes/capitalized phrases
  const scrubbedPool = primarySearchPool
    .split('\n')
    .filter(
      (line) =>
        !/^\s*-\s*(?:slug|id|presetId)=|kind=\w+\s*\|\s*locator=|^\s*-\s*\[(?:rt|RT)-/i.test(
          line,
        ),
    )
    .join('\n');

  const quotedMatches = scrubbedPool.matchAll(/["'「『“]([^"'」』”\n]{2,36})["'」』”]/g);
  for (const qm of quotedMatches) {
    if (isCleanKeywordCandidate(qm[1])) {
      return qm[1].trim();
    }
  }

  const assetCodeMatch = /\b(?:Lamp\s*#?\d+|Pole\s*#?\d+|(?:Wall\s+)?Relay\s+Cabinet\s+R-?\d+|#?WO-?\d+|Breaker\s+Box\s+#?[A-Z0-9-]+)\b/i.exec(
    scrubbedPool,
  );
  if (assetCodeMatch && isCleanKeywordCandidate(assetCodeMatch[0])) {
    return assetCodeMatch[0].trim();
  }

  if (sourceTitleClean && isCleanKeywordCandidate(sourceTitleClean)) {
    return sourceTitleClean.slice(0, 36);
  }

  const capitalized =
    scrubbedPool.match(/\b[A-Z][A-Za-z0-9#-]{2,24}(?:\s+[A-Z0-9#][A-Za-z0-9#-]{1,20})?\b/g) ?? [];
  for (const cand of capitalized) {
    if (isCleanKeywordCandidate(cand)) {
      return cand.trim();
    }
  }

  return 'Relay Cabinet R-04';
}

function extractPromptContext(
  fullText: string,
  userPromptTail: string,
  attachments: Array<{ mimeType?: string; filename?: string }>,
  mode: MockLlmMode,
): PromptContext {
  const modality = detectModalityFromContext(fullText, attachments);

  const directiveMatch =
    /^[ \t]*(?:Researcher Command|Researcher Instruction|Researcher Evolution Request|Researcher Refinement Request|Researcher Prompt \/ Custom Focus|Researcher Audit Focus|Instruction)\s*:\s*(.+)$/im.exec(
      fullText,
    );
  const researcherDirective = directiveMatch ? directiveMatch[1].trim() : null;

  const rawSliceIds = extractRegexMatches(
    fullText,
    /\b(?:SLC-[A-Za-z0-9_-]+|slc-[A-Za-z0-9_-]+|slice-[A-Za-z0-9_-]+|slc_[A-Za-z0-9_-]+)\b/gi,
  );
  const rawAnchorIds = extractRegexMatches(
    fullText,
    /\b(?:[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*-anc-[A-Za-z0-9_-]+|S0\d-[A-Za-z0-9_-]+|REG-[A-Za-z0-9_-]+|KF-[A-Za-z0-9_-]+|anc-[A-Za-z0-9_-]+|anchor-[A-Za-z0-9_-]+|anc_[A-Za-z0-9_-]+)\b/gi,
  );
  const rawSourceIds = extractRegexMatches(
    fullText,
    /\b(?:SRC-[A-Za-z0-9_-]+|src-[A-Za-z0-9_-]+|source-[A-Za-z0-9_-]+|src_[A-Za-z0-9_-]+)\b/gi,
  ).filter((id) => !/-anc-/i.test(id));
  const rawEntityTypeIds = extractRegexMatches(
    fullText,
    /\b(?:ET-[A-Za-z0-9_-]+|et-[A-Za-z0-9_-]+|et_[A-Za-z0-9_-]+)\b/gi,
  ).filter((id) => !/(?:does-not-exist|missing|nonexistent|unknown)/i.test(id));
  const rawRelationTypeIds = extractRegexMatches(
    fullText,
    /\b(?:RT-[A-Za-z0-9_-]+|rt-[A-Za-z0-9_-]+|rt_[A-Za-z0-9_-]+)\b/gi,
  ).filter((id) => !/(?:does-not-exist|missing|nonexistent|unknown)/i.test(id));
  const rawNodeIds = extractRegexMatches(
    fullText,
    /\b(?:node[-_][A-Za-z0-9_-]+|cn[-_][A-Za-z0-9_-]+)\b/gi,
  ).filter((id) => !/(?:hallucinated|nonexistent|ghost|phantom|missing|unknown)/i.test(id));
  const rawEdgeIds = extractRegexMatches(
    fullText,
    /\b(?:REL-[A-Za-z0-9_-]+|rel-[A-Za-z0-9_-]+|triple-[A-Za-z0-9_-]+|edge-[A-Za-z0-9_-]+|rel_[A-Za-z0-9_-]+)\b/gi,
  ).filter((id) => !/(?:hallucinated|nonexistent|ghost|phantom|missing|unknown)/i.test(id));
  const rawThemes = extractRegexMatches(
    fullText,
    /\b(?:contradiction|mobility|hardware|theme-[a-z0-9_-]+)\b/g,
  );

  const explicitZeroGraph =
    rawNodeIds.length === 0 &&
    rawEdgeIds.length === 0 &&
    /"canonicalNodes"\s*:\s*\[\s*\]|0\s+nodes?\s+and\s+0\s+(?:edges|links)|empty\s+graph|ACTIVE SUBGRAPH ENTITIES[^\n]*count=0/i.test(
      fullText,
    );

  const effectiveTail = userPromptTail || fullText.slice(-1200);
  const validNodeIdSet = rawNodeIds.length > 0 ? new Set(rawNodeIds) : null;
  const validEntityTypeIdSet = rawEntityTypeIds.length > 0 ? new Set(rawEntityTypeIds) : null;

  return {
    fullText,
    userPromptTail: effectiveTail,
    researcherDirective,
    modality,
    sliceIds: rawSliceIds.length > 0 ? rawSliceIds : ['SLC-01', 'SLC-02', 'SLC-06'],
    sourceIds: rawSourceIds.length > 0 ? rawSourceIds : ['SRC-01', 'SRC-03'],
    anchorIds: rawAnchorIds,
    entityTypeIds:
      rawEntityTypeIds.length > 0
        ? rawEntityTypeIds
        : ['ET-ASSET', 'ET-PLACE', 'ET-INCIDENT', 'ET-RECORD', 'ET-ACTOR'],
    relationTypeIds:
      rawRelationTypeIds.length > 0
        ? rawRelationTypeIds
        : ['RT-LOCATED', 'RT-CONTRADICTS', 'RT-CAUSES', 'RT-CLAIMS-FIX'],
    nodeIds: explicitZeroGraph
      ? []
      : rawNodeIds.length > 0
        ? rawNodeIds
        : ['node-lamp-07', 'node-east-alley', 'node-wo-612', 'node-blackout', 'node-relay-r04'],
    edgeIds: explicitZeroGraph
      ? []
      : rawEdgeIds.length > 0
        ? rawEdgeIds
        : ['REL-01', 'REL-02', 'REL-05', 'REL-06'],
    themeSlugs: rawThemes.length > 0 ? rawThemes : ['contradiction', 'hardware'],
    namedNodes: extractNamedPairs(fullText, '(?:node|cn)[-_][A-Za-z0-9_-]+').filter((pair) =>
      validNodeIdSet ? validNodeIdSet.has(pair.id) : true,
    ),
    namedEntityTypes: extractNamedPairs(fullText, '(?:ET|et)[-_][A-Za-z0-9_-]+').filter((pair) =>
      validEntityTypeIdSet ? validEntityTypeIdSet.has(pair.id) : true,
    ),
    explicitZeroGraph,
    zeroMatchRequested: /__E2E_ZERO_MATCH__/i.test(fullText),
    injectHallucination:
      mode.injectHallucinatedCitations || /__E2E_INJECT_HALLUCINATION__/i.test(fullText),
    primaryKeyword: extractPrimaryKeyword(fullText, researcherDirective, effectiveTail),
  };
}

// ============================================================================
// Layer 2: Skill Blueprint Builders (A–H) + Strict JSON Schema Projector
// ============================================================================

type SkillBlueprintKind =
  | 'modality_or_slicer'
  | 'curation_scoper'
  | 'ontology_architect'
  | 'kg_extractor'
  | 'epistemic_auditor'
  | 'graph_curator'
  | 'grounded_synthesizer'
  | 'intent_router';

function detectSkillBlueprint(
  schemaName: string | null,
  rootProps: string[],
  ctx: PromptContext,
): SkillBlueprintKind {
  const sName = (schemaName ?? '').toLowerCase();
  const propSet = new Set(rootProps.map((p) => p.toLowerCase()));
  const textLower = ctx.fullText.toLowerCase();

  // MUST check modality_or_slicer BEFORE grounded_synthesizer so 'multimodal_slice_synthesis' routes here!
  if (
    sName.includes('slice') ||
    sName.includes('slicer') ||
    sName.includes('parser') ||
    sName.includes('modality') ||
    sName.includes('anchor') ||
    propSet.has('anchors') ||
    propSet.has('sourceanchors') ||
    propSet.has('slices') ||
    propSet.has('dataslices') ||
    propSet.has('newthemes') ||
    propSet.has('epistemicboundary')
  ) {
    return 'modality_or_slicer';
  }

  if (
    sName.includes('scoper') ||
    sName.includes('curation') ||
    propSet.has('modalities') ||
    propSet.has('excludesourceids') ||
    propSet.has('includesourceids') ||
    propSet.has('minsimilarity') ||
    propSet.has('semanticquery') ||
    propSet.has('semantic_query') ||
    propSet.has('focusedsliceids') ||
    propSet.has('matchedsliceids') ||
    propSet.has('modalityfilter')
  ) {
    return 'curation_scoper';
  }

  if (
    sName.includes('ontology') ||
    sName.includes('lens') ||
    propSet.has('newentitytypes') ||
    propSet.has('sharedentitytypes') ||
    propSet.has('lenses') ||
    propSet.has('candidatelenses') ||
    propSet.has('proposedlenses') ||
    (propSet.has('entitytypes') && propSet.has('relationtypes'))
  ) {
    return 'ontology_architect';
  }

  if (
    sName.includes('extractor') ||
    sName.includes('resolver') ||
    sName.includes('kg_extraction') ||
    propSet.has('observedtriples') ||
    propSet.has('mentions') ||
    propSet.has('entitymentions') ||
    propSet.has('canonicalnodes') ||
    (propSet.has('entities') && (propSet.has('relations') || propSet.has('triples')))
  ) {
    return 'kg_extractor';
  }

  if (
    sName.includes('curator') ||
    sName.includes('override') ||
    sName.includes('governance') ||
    propSet.has('needsclarification') ||
    propSet.has('overridekind') ||
    propSet.has('override_kind') ||
    propSet.has('mergedintonodeid') ||
    propSet.has('operations') ||
    propSet.has('curateactions')
  ) {
    return 'graph_curator';
  }

  if (
    sName.includes('synthes') ||
    sName.includes('artifact') ||
    sName.includes('deliverable') ||
    sName.includes('section_rewrite') ||
    propSet.has('sections') ||
    propSet.has('rewrittensections') ||
    propSet.has('rewrittensection')
  ) {
    return 'grounded_synthesizer';
  }

  if (
    sName.includes('auditor') ||
    sName.includes('epistemic') ||
    propSet.has('inferredtriples') ||
    propSet.has('isolatedclaimnodeids') ||
    propSet.has('brokenchainnotes') ||
    propSet.has('evidencegaps') ||
    propSet.has('evidence_gaps') ||
    propSet.has('tensions') ||
    propSet.has('hypotheses')
  ) {
    return 'epistemic_auditor';
  }

  if (
    sName.includes('router') ||
    sName.includes('intent') ||
    sName.includes('orchestrat') ||
    propSet.has('intent') ||
    propSet.has('skill') ||
    propSet.has('skillname') ||
    propSet.has('skillchain')
  ) {
    return 'intent_router';
  }

  if (textLower.includes('multimodal-slicer') || textLower.includes('source_anchors')) {
    return 'modality_or_slicer';
  }
  if (textLower.includes('ontology-architect')) return 'ontology_architect';
  if (textLower.includes('kg-extractor-resolver')) return 'kg_extractor';
  if (textLower.includes('epistemic-auditor')) return 'epistemic_auditor';
  if (textLower.includes('graph-curator')) return 'graph_curator';
  if (textLower.includes('grounded-synthesizer')) return 'grounded_synthesizer';
  if (textLower.includes('curation-scoper')) return 'curation_scoper';

  return 'modality_or_slicer';
}

function buildBlueprintA_ModalityAndSlicer(ctx: PromptContext): Record<string, unknown> {
  const kw = ctx.primaryKeyword;
  const durMatch = /Measured Audio Duration\s*:\s*(\d+(?:\.\d+)?)s/i.exec(ctx.fullText);
  const measuredAudioDur = durMatch ? Math.max(2, Number(durMatch[1])) : 12;

  let anchors: Array<Record<string, unknown>>;

  if (ctx.modality === 'audio') {
    const mid = Math.max(1, Math.min(5, Math.floor(measuredAudioDur / 2)));
    const end = Math.max(mid + 1, Math.min(11, Math.floor(measuredAudioDur)));
    anchors = [
      {
        id: ctx.anchorIds[0] ?? 'anc-audio-1',
        anchorIndex: 0,
        anchorKind: 'speaker_turn',
        pageNo: null,
        locator: `00:00–00:${String(mid).padStart(2, '0')}`,
        startSec: 0,
        endSec: mid,
        bbox: null,
        speaker: 'Field Researcher',
        rawText: `Standing beneath Lamp #07 (${kw}) at 22:15; luminaire remains dark while commuters detour.`,
        markdownTable: null,
        latex: null,
        figureCaption: null,
        footnoteMarker: null,
        acousticEvent: null,
        scene: null,
        structuredPayload: null,
      },
      {
        id: ctx.anchorIds[1] ?? 'anc-audio-2',
        anchorIndex: 1,
        anchorKind: 'audio_event',
        pageNo: null,
        locator: `00:${String(mid).padStart(2, '0')}–00:${String(end).padStart(2, '0')}`,
        startSec: mid,
        endSec: end,
        bbox: null,
        speaker: null,
        rawText: `Repeated 0.1 Hz metallic relay clicking inside Wall Relay Cabinet R-04 / Breaker Box #B14.`,
        markdownTable: null,
        latex: null,
        figureCaption: null,
        footnoteMarker: null,
        acousticEvent: '0.1 Hz unlatched relay click',
        scene: null,
        structuredPayload: {
          acousticEvent: '0.1 Hz unlatched relay click',
        },
      },
    ];
  } else if (ctx.modality === 'image') {
    anchors = [
      {
        id: ctx.anchorIds[0] ?? 'anc-img-1',
        anchorIndex: 0,
        anchorKind: 'image_region',
        pageNo: null,
        locator: 'Region #1 · Dark Luminaire',
        startSec: null,
        endSec: null,
        bbox: { x: 18, y: 12, w: 30, h: 34 },
        x: 18,
        y: 12,
        w: 30,
        h: 34,
        label: 'Unlit Luminaire #07',
        caption: `Dark luminaire head on Pole #07 (${kw}) above wet alley pavement.`,
        speaker: null,
        rawText: `Dark luminaire head on Pole #07 (${kw}) above wet alley pavement.`,
        markdownTable: null,
        latex: null,
        figureCaption: null,
        footnoteMarker: null,
        acousticEvent: null,
        scene: null,
        structuredPayload: null,
      },
      {
        id: ctx.anchorIds[1] ?? 'anc-img-2',
        anchorIndex: 1,
        anchorKind: 'image_region',
        pageNo: null,
        locator: 'Region #2 · Relay Cabinet R-04',
        startSec: null,
        endSec: null,
        bbox: { x: 58, y: 46, w: 28, h: 36 },
        x: 58,
        y: 46,
        w: 28,
        h: 36,
        label: 'Wall Relay Cabinet R-04',
        caption: 'Weathered electrical cabinet R-04 with unlatched inspection seal.',
        speaker: null,
        rawText: 'Weathered electrical cabinet R-04 with unlatched inspection seal.',
        markdownTable: null,
        latex: null,
        figureCaption: null,
        footnoteMarker: null,
        acousticEvent: null,
        scene: null,
        structuredPayload: null,
      },
    ];
  } else if (ctx.modality === 'video') {
    anchors = [
      {
        id: ctx.anchorIds[0] ?? 'anc-vid-1',
        anchorIndex: 0,
        anchorKind: 'video_keyframe',
        pageNo: null,
        locator: '00:01–00:06',
        timestampSec: 2,
        startSec: 1,
        endSec: 6,
        scene: 'alley-approach',
        caption: `Approach frame showing zero light cone beneath Lamp #07 (${kw}) at East Alley entry.`,
        bbox: null,
        speaker: null,
        rawText: `Approach frame showing zero light cone beneath Lamp #07 (${kw}) at East Alley entry.`,
        markdownTable: null,
        latex: null,
        figureCaption: null,
        footnoteMarker: null,
        acousticEvent: null,
        structuredPayload: { scene: 'alley-approach' },
      },
      {
        id: ctx.anchorIds[1] ?? 'anc-vid-2',
        anchorIndex: 1,
        anchorKind: 'video_keyframe',
        pageNo: null,
        locator: '00:06–00:12',
        timestampSec: 8,
        startSec: 6,
        endSec: 12,
        scene: 'pedestrian-detour',
        caption: 'Night-shift pedestrians halt at dark threshold and detour toward lit South Street.',
        bbox: null,
        speaker: null,
        rawText: 'Night-shift pedestrians halt at dark threshold and detour toward lit South Street.',
        markdownTable: null,
        latex: null,
        figureCaption: null,
        footnoteMarker: null,
        acousticEvent: null,
        structuredPayload: { scene: 'pedestrian-detour' },
      },
    ];
  } else {
    const mdTable =
      '| Asset | Daytime Status | Night Lux |\n| --- | --- | --- |\n| Lamp #07 | Closed | 0.4 lux |';
    const latexStr = 'E_{min} = \\Phi / A = 0.4\\text{ lux} < 2.0\\text{ lux}';
    anchors = [
      {
        id: ctx.anchorIds[0] ?? 'anc-doc-1',
        anchorIndex: 0,
        anchorKind: 'paragraph',
        pageNo: 1,
        locator: 'Page 1 · Clause 4.2',
        startSec: null,
        endSec: null,
        bbox: null,
        speaker: null,
        rawText: `Work Order #WO-612 closed daytime driver replacement on Lamp #07 (${kw}); Relay Cabinet R-04 dusk contactor left untested.`,
        markdownTable: null,
        latex: null,
        figureCaption: null,
        footnoteMarker: null,
        acousticEvent: null,
        scene: null,
        structuredPayload: null,
      },
      {
        id: ctx.anchorIds[1] ?? 'anc-doc-2',
        anchorIndex: 1,
        anchorKind: 'table',
        pageNo: 1,
        locator: 'Page 1 · Table 1',
        startSec: null,
        endSec: null,
        bbox: { x: 10, y: 38, w: 80, h: 24 },
        speaker: null,
        rawText: mdTable,
        markdownTable: mdTable,
        latex: null,
        figureCaption: null,
        footnoteMarker: null,
        acousticEvent: null,
        scene: null,
        structuredPayload: {
          markdownTable: mdTable,
        },
      },
      {
        id: ctx.anchorIds[2] ?? 'anc-doc-3',
        anchorIndex: 2,
        anchorKind: 'formula',
        pageNo: 2,
        locator: 'Page 2 · Formula 1',
        startSec: null,
        endSec: null,
        bbox: { x: 15, y: 66, w: 70, h: 12 },
        speaker: null,
        rawText: latexStr,
        markdownTable: null,
        latex: latexStr,
        figureCaption: null,
        footnoteMarker: null,
        acousticEvent: null,
        scene: null,
        structuredPayload: {
          latex: latexStr,
        },
      },
    ];
  }

  // Parse prompt-supplied `[anchorId] kind=... | locator="..."\n<rawText>` blocks if present
  const promptAnchorMap = new Map<
    string,
    { anchorKind: string; locator: string; rawText: string }
  >();
  const ancBlockRx =
    /\[([A-Za-z0-9_-]+)\]\s*kind=([a-z_]+)\s*\|\s*locator="([^"]*)"[^\n]*\n([^\n[]+)/g;
  let ancMatch: RegExpExecArray | null;
  while ((ancMatch = ancBlockRx.exec(ctx.fullText)) !== null) {
    promptAnchorMap.set(ancMatch[1], {
      anchorKind: ancMatch[2],
      locator: ancMatch[3],
      rawText: ancMatch[4].trim(),
    });
  }

  const methodByModality: Record<SourceModality, string> = {
    document: 'Native PDF Layout Slice',
    audio: 'Acoustic Event Slice',
    image: 'Region Grounding',
    video: 'Temporal Keyframe Slice',
  };

  const targetSliceAnchors: Array<Record<string, unknown>> =
    ctx.anchorIds.length > 0
      ? ctx.anchorIds.map((aid, idx) => {
          const baseAnc = anchors[idx % anchors.length];
          const fromPrompt = promptAnchorMap.get(aid);
          return {
            ...baseAnc,
            id: aid,
            anchorIndex: idx,
            anchorKind: fromPrompt?.anchorKind ?? baseAnc.anchorKind,
            locator: fromPrompt?.locator || baseAnc.locator,
            rawText: fromPrompt?.rawText || baseAnc.rawText,
          };
        })
      : anchors;

  const slices = targetSliceAnchors.map((anc, idx) => ({
    anchorIndex: idx,
    anchorId: String(anc.id),
    anchorKind: anc.anchorKind,
    pageNo: anc.pageNo,
    method: methodByModality[ctx.modality],
    locator: anc.locator,
    headline:
      idx === 0
        ? `${kw} · Primary Field Evidence (${String(anc.locator)})`
        : idx === 1
          ? `Relay Cabinet R-04 Contactor Anomaly (${String(anc.locator)})`
          : `Quantitative Threshold Check (${String(anc.locator)})`,
    summary: String(anc.rawText),
    rawQuote: String(anc.rawText),
    highlightSpan: kw,
    fields: [
      { label: 'Modality', value: ctx.modality },
      { label: 'Primary Cue', value: idx === 0 ? kw : 'Relay Cabinet R-04' },
    ],
    signals: [kw, 'Relay Cabinet R-04', 'Work Order #WO-612'],
    themes: ['contradiction', 'hardware'],
    themeSlugs: ['contradiction', 'hardware'],
    boundary:
      'Establishes localized field condition and hardware state at R-04 / Lamp #07; cannot alone verify upstream substation feeder telemetry.',
    epistemicBoundary:
      'Establishes localized field condition and hardware state at R-04 / Lamp #07; cannot alone verify upstream substation feeder telemetry.',
    audioRangeSec:
      ctx.modality === 'audio'
        ? [Number(anc.startSec ?? 0), Number(anc.endSec ?? 5)]
        : null,
    videoRangeSec:
      ctx.modality === 'video'
        ? [Number(anc.startSec ?? 1), Number(anc.endSec ?? 6)]
        : null,
    startSec: anc.startSec,
    endSec: anc.endSec,
    bbox: anc.bbox,
  }));

  const themes = [
    {
      slug: 'contradiction',
      label: 'Repair vs. Field Reality',
      takeaway: 'Daytime closure log vs. observed nocturnal anomaly',
      description: 'Contrasts formal closure records against direct night-shift field observations.',
    },
    {
      slug: 'hardware',
      label: 'Relay & Hardware State',
      takeaway: `${kw} & Wall Relay R-04 physical diagnostics`,
      description: 'Tracks physical, visual, and acoustic diagnostics on field hardware.',
    },
  ];

  return {
    summary: `Parsed ${anchors.length} multimodal anchors and curated ${slices.length} grounded evidence slices for ${kw}.`,
    meta:
      ctx.modality === 'audio'
        ? `Audio · 00:${String(Math.floor(measuredAudioDur)).padStart(2, '0')} · Field Recording`
        : ctx.modality === 'video'
          ? 'Video · 00:12 · Field Clip'
          : ctx.modality === 'image'
            ? 'Photo · 16:10 · Site Evidence'
            : 'PDF · 2 pages · Field Dossier',
    dateRecorded: '2026-03-19',
    durationSec:
      ctx.modality === 'audio'
        ? measuredAudioDur
        : ctx.modality === 'video'
          ? 12
          : null,
    anchors,
    sourceAnchors: anchors,
    slices,
    dataSlices: slices,
    themes,
    projectThemes: themes,
    proposedThemes: themes,
    newThemes: themes,
  };
}

function buildBlueprintB_CurationScoper(ctx: PromptContext): Record<string, unknown> {
  const instrMatch = /^[ \t]*Researcher Instruction\s*:\s*(.+)$/im.exec(ctx.fullText);
  const instructionText = (
    instrMatch ? instrMatch[1] : (ctx.researcherDirective ?? ctx.userPromptTail)
  ).trim();
  const instrLower = instructionText.toLowerCase();

  if (ctx.zeroMatchRequested || /__E2E_ZERO_MATCH__/i.test(instructionText)) {
    return {
      mode: 'filter',
      modalities: null,
      sourceIds: null,
      excludeSourceIds: null,
      includeSourceIds: null,
      themeSlugs: null,
      signals: ['__E2E_NO_SUCH_SIGNAL__'],
      keywords: ['__E2E_ZERO_MATCH__'],
      semanticQuery: '__E2E_ZERO_MATCH__',
      minSimilarity: 0.99,
      topK: 5,
      rationale: 'Zero-match probe requested; no slices satisfy impossible filter.',
      // Legacy / helper aliases
      modalityFilter: null,
      sourceFilterId: null,
      signalFilter: '__NONEXISTENT_SIGNAL__',
      themeFilter: null,
      similarityThreshold: 0.99,
      resetFilters: false,
      focusAll: false,
      matchedSliceIds: [],
      focusedSliceIds: [],
      sliceIds: [],
      summary: 'No slices matched the requested filter criteria; preserved recovery guidance.',
      reasoning: 'Zero slices met the requested strict filter criteria.',
    };
  }

  const wantsReset =
    /\b(reset|restore(?:\s+all)?|show\s+all|focus\s+all|all\s+slices|clear\s+filter|unfilter|full\s+pool)\b/i.test(
      instrLower,
    ) || /(恢复全部|显示全部|重置筛选|全部切片|恢复所有|取消筛选)/.test(instructionText);

  if (wantsReset) {
    return {
      mode: 'reset_all',
      modalities: null,
      sourceIds: null,
      excludeSourceIds: null,
      includeSourceIds: null,
      themeSlugs: null,
      signals: null,
      keywords: null,
      semanticQuery: null,
      minSimilarity: null,
      topK: null,
      rationale: 'Restored all Stage 01 slices and sources into active curation scope.',
      modalityFilter: null,
      sourceFilterId: null,
      signalFilter: null,
      themeFilter: null,
      similarityThreshold: null,
      resetFilters: true,
      focusAll: true,
      matchedSliceIds: ctx.sliceIds,
      focusedSliceIds: ctx.sliceIds,
      sliceIds: ctx.sliceIds,
      summary: `Restored all ${ctx.sliceIds.length} slices to active focus.`,
      reasoning: 'Restored full Stage 01 slice pool.',
    };
  }

  let modalityFilter: SourceModality | null = null;
  if (/\b(audio|voice|acoustic|wav|mp3|recordings?)\b/i.test(instrLower) || /(音频|录音|语音)/.test(instructionText)) {
    modalityFilter = 'audio';
  } else if (/\b(video|clip|footage|keyframe|mp4)\b/i.test(instrLower) || /(视频|录像|关键帧)/.test(instructionText)) {
    modalityFilter = 'video';
  } else if (/\b(photo|image|picture|png|jpe?g)\b/i.test(instrLower) || /(照片|图片|图像)/.test(instructionText)) {
    modalityFilter = 'image';
  } else if (
    /\b(pdf|documents?\s+only|only\s+documents?|document\s+slices?|text\s+notes?)\b/i.test(instrLower) ||
    /(仅文档|文档切片|PDF)/.test(instructionText)
  ) {
    modalityFilter = 'document';
  }

  let candidateTheme: string | null = null;
  if (/\b(contradict|tension|wo-?612)\b/i.test(instrLower) || /(矛盾|工单)/.test(instructionText)) {
    candidateTheme = 'contradiction';
  } else if (/\b(mobility|detour|pedestrian)\b/i.test(instrLower) || /(绕行|行人)/.test(instructionText)) {
    candidateTheme = 'mobility';
  } else if (/\b(hardware|relay|breaker|r-?04)\b/i.test(instrLower) || /(硬件|继电器|配电)/.test(instructionText)) {
    candidateTheme = 'hardware';
  }

  const hasThemeInventory = /Available Project Themes:/i.test(ctx.fullText);
  const themeExistsInPrompt =
    candidateTheme !== null &&
    (!hasThemeInventory ||
      new RegExp(`slug="${candidateTheme}"`, 'i').test(ctx.fullText));
  const themeFilter = themeExistsInPrompt ? candidateTheme : null;

  const selectedSlices = ctx.sliceIds.slice(0, Math.max(1, Math.ceil(ctx.sliceIds.length / 2)));
  const cleanSemanticQuery =
    instructionText
      .replace(/^Slices:\s*[A-Za-z0-9_,\s-]+\.\s*/i, '')
      .trim()
      .slice(0, 180) || 'hardware relay fault';

  return {
    mode: 'filter',
    modalities: modalityFilter ? [modalityFilter] : null,
    sourceIds: null,
    excludeSourceIds: null,
    includeSourceIds: null,
    themeSlugs: themeFilter ? [themeFilter] : null,
    signals: null,
    keywords: null,
    semanticQuery: cleanSemanticQuery,
    minSimilarity: 0.22,
    topK: 12,
    rationale: 'Scoped Stage 01 slices via hybrid semantic & dimensional filters.',
    modalityFilter,
    sourceFilterId: null,
    signalFilter: null,
    themeFilter,
    similarityThreshold: 0.22,
    resetFilters: false,
    focusAll: false,
    matchedSliceIds: selectedSlices,
    focusedSliceIds: selectedSlices,
    sliceIds: selectedSlices,
    summary: `Scoped focus to ${selectedSlices.length} semantically aligned evidence slices.`,
    reasoning: 'Combined dimensional cues and pgvector cosine similarity scoping.',
  };
}

function extractCustomOntologyNames(
  evoText: string,
  explicitHintJson: Record<string, unknown> | null,
): {
  entityName: string;
  relationName: string;
  color: EntityColorKey;
  hintFromTypeId: string | null;
  hintToTypeId: string | null;
} {
  let entityName = '';
  let relationName = '';
  let color: EntityColorKey = 'forest';
  let hintFromTypeId: string | null = null;
  let hintToTypeId: string | null = null;

  if (explicitHintJson) {
    if (typeof explicitHintJson.entityName === 'string' && explicitHintJson.entityName.trim()) {
      entityName = explicitHintJson.entityName.trim();
    }
    if (typeof explicitHintJson.relationName === 'string' && explicitHintJson.relationName.trim()) {
      relationName = explicitHintJson.relationName.trim().toUpperCase();
    }
    if (
      typeof explicitHintJson.color === 'string' &&
      (['teal', 'lapis', 'amber', 'crimson', 'plum', 'forest'] as const).includes(
        explicitHintJson.color as EntityColorKey,
      )
    ) {
      color = explicitHintJson.color as EntityColorKey;
    }
    if (typeof explicitHintJson.fromTypeId === 'string' && explicitHintJson.fromTypeId.trim()) {
      hintFromTypeId = explicitHintJson.fromTypeId.trim();
    }
    if (typeof explicitHintJson.toTypeId === 'string' && explicitHintJson.toTypeId.trim()) {
      hintToTypeId = explicitHintJson.toTypeId.trim();
    }
  }

  if (!entityName) {
    const quoted = /["'「『“]([A-Za-z\u4e00-\u9fff][A-Za-z0-9_\s\u4e00-\u9fff-]{1,30})["'」』”]/.exec(
      evoText,
    );
    const pascalMatch = [...evoText.matchAll(/\b([A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+)\b/g)]
      .map((m) => m[1])
      .find(
        (w) =>
          !/^(?:GridAsset|OfficialRecord|EastAlley|SouthStreet|FieldNotes|Case04|SocioTechnical)$/i.test(
            w,
          ),
      );
    const namedMatch =
      /(?:entity\s*type|custom\s*dimension|called|named|新增.*?(?:实体类型|类型|维度))\s*[:：]?\s*["'「『“]?([A-Za-z\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff-]{1,28})/i.exec(
        evoText,
      );
    const namedCandidate =
      namedMatch &&
      !/^(?:and|or|to|for|in|with|from|on|the|that|which|model|track|capture)$/i.test(
        namedMatch[1].trim(),
      )
        ? namedMatch[1].trim()
        : null;

    if (quoted) {
      entityName = quoted[1].trim();
    } else if (pascalMatch) {
      entityName = pascalMatch;
    } else if (namedCandidate) {
      entityName = namedCandidate;
    } else if (/(治理盲区)/.test(evoText)) {
      entityName = '治理盲区';
    } else if (/barrier/i.test(evoText)) {
      entityName = 'BarrierThreshold';
    } else if (/weather/i.test(evoText)) {
      entityName = 'WeatherCondition';
    } else {
      entityName = 'GovernanceGap';
    }
  }

  if (!relationName) {
    const relExplicit =
      /(?:relation(?:\s*type)?|link|edge)\s*(?:called|named)?\s*["']?([A-Z][A-Z0-9_]{2,28})["']?/i.exec(
        evoText,
      );
    const upperSnake = /\b([A-Z]{2,}(?:_[A-Z0-9]+)+)\b/.exec(evoText);
    if (relExplicit) {
      relationName = relExplicit[1].toUpperCase();
    } else if (upperSnake) {
      relationName = upperSnake[1].toUpperCase();
    } else {
      relationName = 'IMPACTS_OPERATION';
    }
  }

  if (!explicitHintJson?.color) {
    for (const c of ['teal', 'lapis', 'amber', 'crimson', 'plum', 'forest'] as const) {
      if (new RegExp(`\\b${c}\\b`, 'i').test(evoText)) {
        color = c;
        break;
      }
    }
  }

  return { entityName, relationName, color, hintFromTypeId, hintToTypeId };
}

function buildBlueprintC_OntologyArchitect(
  ctx: PromptContext,
  entityIdStyle: 'id' | 'slug' | 'name',
  rootProps: string[],
): Record<string, unknown> {
  const propSet = new Set(rootProps.map((p) => p.toLowerCase()));
  const evoHeaderMatch = /^[ \t]*Researcher Evolution Request\s*:\s*(.+)$/im.exec(ctx.fullText);
  const explicitHintMatch = /^[ \t]*Explicit Structured Hint\s*:\s*(\{[^\n]+\})/im.exec(
    ctx.fullText,
  );
  let explicitHintObj: Record<string, unknown> | null = null;
  if (explicitHintMatch) {
    try {
      explicitHintObj = JSON.parse(explicitHintMatch[1]) as Record<string, unknown>;
    } catch {
      explicitHintObj = null;
    }
  }

  const evoRequestText = (
    evoHeaderMatch ? evoHeaderMatch[1] : (ctx.researcherDirective ?? ctx.userPromptTail)
  ).trim();

  const isEvolution =
    propSet.has('newentitytypes') ||
    Boolean(evoHeaderMatch) ||
    Boolean(explicitHintObj) ||
    /\b(evolve|add\s+(?:custom|new|entity|relation)|custom\s+(?:dimension|type|entity))\b/i.test(
      evoRequestText,
    ) ||
    /(新增|添加).*(维度|实体|关系|类型)/.test(evoRequestText);

  const sharedEntities = [
    {
      key: 'ET-ASSET',
      id: 'ET-ASSET',
      slug: 'grid-asset',
      name: 'GridAsset',
      color: 'amber' as EntityColorKey,
      description: 'Physical field hardware, luminaires, relays, and instrumentation.',
      examples: 'Lamp #07, Wall Relay Cabinet R-04',
      origin: 'agent',
    },
    {
      key: 'ET-PLACE',
      id: 'ET-PLACE',
      slug: 'corridor',
      name: 'Corridor',
      color: 'lapis' as EntityColorKey,
      description: 'Spatial corridors, junctions, zones, and operational sites.',
      examples: 'East Alley Junction, South Street',
      origin: 'agent',
    },
    {
      key: 'ET-INCIDENT',
      id: 'ET-INCIDENT',
      slug: 'condition',
      name: 'Condition',
      color: 'crimson' as EntityColorKey,
      description: 'Observed failures, hazards, outages, and anomalous states.',
      examples: 'Post-Repair Darkness, Contactor Chatter',
      origin: 'agent',
    },
    {
      key: 'ET-RECORD',
      id: 'ET-RECORD',
      slug: 'official-record',
      name: 'OfficialRecord',
      color: 'plum' as EntityColorKey,
      description: 'Maintenance logs, institutional tickets, and audit documents.',
      examples: 'Work Order #WO-612',
      origin: 'agent',
    },
    {
      key: 'ET-ACTOR',
      id: 'ET-ACTOR',
      slug: 'actor',
      name: 'Actor',
      color: 'teal' as EntityColorKey,
      description: 'Human participants, residents, operators, and field teams.',
      examples: 'Resident Lin, Patrol Team',
      origin: 'agent',
    },
  ];

  const refOf = (idx: number): string => {
    const e = sharedEntities[idx];
    return entityIdStyle === 'slug' ? e.slug : entityIdStyle === 'name' ? e.name : e.id;
  };

  const sharedRelations = [
    {
      key: 'RT-LOCATED',
      id: 'RT-LOCATED',
      slug: 'located-at',
      name: 'LOCATED_AT',
      label: 'located at',
      fromEntityKey: sharedEntities[0].key,
      toEntityKey: sharedEntities[1].key,
      fromTypeId: refOf(0),
      toTypeId: refOf(1),
      fromTypeSlug: sharedEntities[0].slug,
      toTypeSlug: sharedEntities[1].slug,
      fromTypeName: sharedEntities[0].name,
      toTypeName: sharedEntities[1].name,
      domain: refOf(0),
      range: refOf(1),
      description: 'Places a physical asset at a spatial corridor or site.',
      isSymmetric: false,
      origin: 'agent',
    },
    {
      key: 'RT-CLAIMS-FIX',
      id: 'RT-CLAIMS-FIX',
      slug: 'claims-repair-of',
      name: 'CLAIMS_REPAIR_OF',
      label: 'claims repair of',
      fromEntityKey: sharedEntities[3].key,
      toEntityKey: sharedEntities[0].key,
      fromTypeId: refOf(3),
      toTypeId: refOf(0),
      fromTypeSlug: sharedEntities[3].slug,
      toTypeSlug: sharedEntities[0].slug,
      fromTypeName: sharedEntities[3].name,
      toTypeName: sharedEntities[0].name,
      domain: refOf(3),
      range: refOf(0),
      description: 'Links an official record to the asset it claims to have serviced.',
      isSymmetric: false,
      origin: 'agent',
    },
    {
      key: 'RT-CONTRADICTS',
      id: 'RT-CONTRADICTS',
      slug: 'contradicts',
      name: 'CONTRADICTS',
      label: 'contradicts',
      fromEntityKey: sharedEntities[2].key,
      toEntityKey: sharedEntities[3].key,
      fromTypeId: refOf(2),
      toTypeId: refOf(3),
      fromTypeSlug: sharedEntities[2].slug,
      toTypeSlug: sharedEntities[3].slug,
      fromTypeName: sharedEntities[2].name,
      toTypeName: sharedEntities[3].name,
      domain: refOf(2),
      range: refOf(3),
      description: 'Captures epistemic conflict between observed condition and official record.',
      isSymmetric: false,
      origin: 'agent',
    },
    {
      key: 'RT-CAUSES',
      id: 'RT-CAUSES',
      slug: 'triggers',
      name: 'TRIGGERS',
      label: 'triggers',
      fromEntityKey: sharedEntities[0].key,
      toEntityKey: sharedEntities[2].key,
      fromTypeId: refOf(0),
      toTypeId: refOf(2),
      fromTypeSlug: sharedEntities[0].slug,
      toTypeSlug: sharedEntities[2].slug,
      fromTypeName: sharedEntities[0].name,
      toTypeName: sharedEntities[2].name,
      domain: refOf(0),
      range: refOf(2),
      description: 'Causal mechanism connecting hardware fault to observed outage condition.',
      isSymmetric: false,
      origin: 'agent',
    },
    {
      key: 'RT-AVOIDS',
      id: 'RT-AVOIDS',
      slug: 'avoids-at-night',
      name: 'AVOIDS_AT_NIGHT',
      label: 'avoids at night',
      fromEntityKey: sharedEntities[4].key,
      toEntityKey: sharedEntities[1].key,
      fromTypeId: refOf(4),
      toTypeId: refOf(1),
      fromTypeSlug: sharedEntities[4].slug,
      toTypeSlug: sharedEntities[1].slug,
      fromTypeName: sharedEntities[4].name,
      toTypeName: sharedEntities[1].name,
      domain: refOf(4),
      range: refOf(1),
      description: 'Behavioral avoidance of an unsafe corridor by human actors.',
      isSymmetric: false,
      origin: 'agent',
    },
  ];

  const lenses = [
    {
      id: 'socio-technical',
      slug: 'socio-technical',
      name: 'Socio-Technical Systems Lens',
      shortLabel: 'Socio-Technical',
      tagline: 'Integrates hardware states, institutional logs, and lived pedestrian routines',
      description: 'Full cross-modal view connecting infrastructure assets, records, and human mobility.',
      entityTypes: sharedEntities,
      relationTypes: sharedRelations,
      entityTypeIds: sharedEntities.map((_, i) => refOf(i)),
      relationTypeIds: sharedRelations.map((r) =>
        entityIdStyle === 'slug' ? r.slug : entityIdStyle === 'name' ? r.name : r.id,
      ),
      entityTypeSlugs: sharedEntities.map((e) => e.slug),
      relationTypeSlugs: sharedRelations.map((r) => r.slug),
      entityMemberships: sharedEntities.map((e) => ({
        entityKey: e.key,
        overrideName: null,
        overrideDescription: null,
        overrideExamples: null,
      })),
      relationMemberships: sharedRelations.map((r) => ({
        relationKey: r.key,
        overrideName: null,
        overrideLabel: null,
        overrideDescription: null,
      })),
      memberships: [],
    },
    {
      id: 'safety-perception',
      slug: 'safety-perception',
      name: 'Safety & Pedestrian Perception Lens',
      shortLabel: 'Safety & Perception',
      tagline: 'Foregrounds darkness hazards, visibility thresholds, and corridor detours',
      description: 'Focuses on lived environmental safety and pedestrian navigation choices.',
      entityTypes: [sharedEntities[4], sharedEntities[1], sharedEntities[0], sharedEntities[2]],
      relationTypes: [sharedRelations[4], sharedRelations[0], sharedRelations[3]],
      entityTypeIds: [refOf(4), refOf(1), refOf(0), refOf(2)],
      relationTypeIds: [sharedRelations[4], sharedRelations[0], sharedRelations[3]].map((r) =>
        entityIdStyle === 'slug' ? r.slug : entityIdStyle === 'name' ? r.name : r.id,
      ),
      entityTypeSlugs: ['actor', 'corridor', 'grid-asset', 'condition'],
      relationTypeSlugs: ['avoids-at-night', 'located-at', 'triggers'],
      entityMemberships: [
        {
          entityKey: sharedEntities[4].key,
          overrideName: 'Night Commuter',
          overrideDescription: null,
          overrideExamples: null,
        },
        {
          entityKey: sharedEntities[1].key,
          overrideName: 'Pedestrian Corridor',
          overrideDescription: null,
          overrideExamples: null,
        },
        {
          entityKey: sharedEntities[0].key,
          overrideName: null,
          overrideDescription: null,
          overrideExamples: null,
        },
        {
          entityKey: sharedEntities[2].key,
          overrideName: 'Visibility Hazard',
          overrideDescription: null,
          overrideExamples: null,
        },
      ],
      relationMemberships: [
        {
          relationKey: sharedRelations[4].key,
          overrideName: null,
          overrideLabel: null,
          overrideDescription: null,
        },
        {
          relationKey: sharedRelations[0].key,
          overrideName: null,
          overrideLabel: null,
          overrideDescription: null,
        },
        {
          relationKey: sharedRelations[3].key,
          overrideName: null,
          overrideLabel: 'creates hazard',
          overrideDescription: null,
        },
      ],
      memberships: [],
    },
    {
      id: 'audit-governance',
      slug: 'audit-governance',
      name: 'Institutional Audit & Failure Chain Lens',
      shortLabel: 'Audit Chain',
      tagline: 'Audits work-order closure claims against physical hardware fault chains',
      description: 'Isolates maintenance tickets, hardware components, and causal fault modes.',
      entityTypes: [sharedEntities[0], sharedEntities[3], sharedEntities[2], sharedEntities[1]],
      relationTypes: [sharedRelations[1], sharedRelations[2], sharedRelations[3]],
      entityTypeIds: [refOf(0), refOf(3), refOf(2), refOf(1)],
      relationTypeIds: [sharedRelations[1], sharedRelations[2], sharedRelations[3]].map((r) =>
        entityIdStyle === 'slug' ? r.slug : entityIdStyle === 'name' ? r.name : r.id,
      ),
      entityTypeSlugs: ['grid-asset', 'official-record', 'condition', 'corridor'],
      relationTypeSlugs: ['claims-repair-of', 'contradicts', 'triggers'],
      entityMemberships: [
        {
          entityKey: sharedEntities[0].key,
          overrideName: 'GridComponent',
          overrideDescription: null,
          overrideExamples: null,
        },
        {
          entityKey: sharedEntities[3].key,
          overrideName: 'AuditTicket',
          overrideDescription: null,
          overrideExamples: null,
        },
        {
          entityKey: sharedEntities[2].key,
          overrideName: null,
          overrideDescription: null,
          overrideExamples: null,
        },
        {
          entityKey: sharedEntities[1].key,
          overrideName: null,
          overrideDescription: null,
          overrideExamples: null,
        },
      ],
      relationMemberships: [
        {
          relationKey: sharedRelations[1].key,
          overrideName: null,
          overrideLabel: null,
          overrideDescription: null,
        },
        {
          relationKey: sharedRelations[2].key,
          overrideName: null,
          overrideLabel: null,
          overrideDescription: null,
        },
        {
          relationKey: sharedRelations[3].key,
          overrideName: null,
          overrideLabel: null,
          overrideDescription: null,
        },
      ],
      memberships: [],
    },
  ];

  if (isEvolution) {
    const custom = extractCustomOntologyNames(evoRequestText, explicitHintObj);
    const customId = `ET-${
      custom.entityName
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'CUSTOM'
    }`;
    const customSlug =
      custom.entityName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'custom-dimension';

    const newEntity = {
      key: customId,
      id: customId,
      slug: customSlug,
      name: custom.entityName,
      color: custom.color,
      description: `Custom analytical dimension capturing ${custom.entityName} across field slices.`,
      examples: `${ctx.primaryKeyword}, R-04 Dusk Contactor`,
      origin: 'user',
    };

    const existingPoolIds = new Set(ctx.entityTypeIds);
    const validFromRef =
      custom.hintFromTypeId && existingPoolIds.has(custom.hintFromTypeId)
        ? custom.hintFromTypeId
        : customId;
    const validToRef =
      custom.hintToTypeId && existingPoolIds.has(custom.hintToTypeId)
        ? custom.hintToTypeId
        : (ctx.entityTypeIds[0] ?? 'ET-ASSET');

    const newRelation = {
      key: `RT-${custom.relationName}`,
      id: `RT-${custom.relationName}`,
      slug: custom.relationName.toLowerCase().replace(/_/g, '-'),
      name: custom.relationName,
      label: custom.relationName.toLowerCase().replace(/_/g, ' '),
      fromRef: validFromRef,
      toRef: validToRef,
      fromEntityKey: validFromRef,
      toEntityKey: validToRef,
      fromTypeId:
        entityIdStyle === 'name'
          ? custom.entityName
          : entityIdStyle === 'slug'
            ? customSlug
            : validFromRef,
      toTypeId: validToRef,
      fromTypeSlug: customSlug,
      toTypeSlug: 'grid-asset',
      fromTypeName: custom.entityName,
      toTypeName: 'GridAsset',
      domain: validFromRef,
      range: validToRef,
      description: `Links ${custom.entityName} to affected operational entities.`,
      isSymmetric: false,
      origin: 'user',
    };

    const evoSummary = `Added custom ontology dimension "${custom.entityName}" and relation "${custom.relationName}".`;
    return {
      mode: 'evolve',
      sharedEntityTypes: sharedEntities,
      sharedRelationTypes: sharedRelations,
      entityTypes: [newEntity],
      newEntityTypes: [newEntity],
      addedEntityTypes: [newEntity],
      entityType: newEntity,
      relationTypes: [newRelation],
      newRelationTypes: [newRelation],
      addedRelationTypes: [newRelation],
      relationType: newRelation,
      lenses,
      candidateLenses: lenses,
      recommendedActiveLensSlug: 'socio-technical',
      replyText: evoSummary,
      summary: evoSummary,
    };
  }

  const coldStartSummary =
    'Induced 3 complementary research lenses over a shared 5-entity, 5-relation ontology pool.';
  return {
    mode: 'cold_start',
    sharedEntityTypes: sharedEntities,
    sharedRelationTypes: sharedRelations,
    entityTypes: sharedEntities,
    relationTypes: sharedRelations,
    lenses,
    candidateLenses: lenses,
    proposedLenses: lenses,
    recommendedActiveLensSlug: 'socio-technical',
    replyText: coldStartSummary,
    summary: coldStartSummary,
  };
}

function buildBlueprintD_KgExtractor(ctx: PromptContext): Record<string, unknown> {
  // Parse structured Target Entity Types, Target Relation Types, Existing Nodes & Focused Slices Batch when present
  const parsedEntityTypes: Array<{ id: string; name: string }> = [];
  const targetEtSectionMatch = /Target Entity Types\s*\(\d+\):\n([\s\S]*?)(?:\n\s*\n|$)/.exec(
    ctx.fullText,
  );
  if (targetEtSectionMatch) {
    const etLineRx = /^-\s*\[([^\]]+)\]\s*([^:\n]+):/gm;
    let m: RegExpExecArray | null;
    while ((m = etLineRx.exec(targetEtSectionMatch[1])) !== null) {
      parsedEntityTypes.push({ id: m[1].trim(), name: m[2].trim() });
    }
  }

  const parsedRelationTypes: Array<{
    id: string;
    name: string;
    fromTypeId: string;
    toTypeId: string;
  }> = [];
  const targetRtSectionMatch = /Target Relation Types\s*\(\d+\):\n([\s\S]*?)(?:\n\s*\n|$)/.exec(
    ctx.fullText,
  );
  if (targetRtSectionMatch) {
    const rtLineRx =
      /^-\s*\[([^\]]+)\]\s*([^\s(]+)[^\n:]*:\s*([A-Za-z0-9_:-]+)\s*->\s*([A-Za-z0-9_:-]+)/gm;
    let m: RegExpExecArray | null;
    while ((m = rtLineRx.exec(targetRtSectionMatch[1])) !== null) {
      parsedRelationTypes.push({
        id: m[1].trim(),
        name: m[2].trim(),
        fromTypeId: m[3].trim(),
        toTypeId: m[4].trim(),
      });
    }
  }

  const existingNodeIdByNormName = new Map<string, string>();
  const existingNodeSectionMatch =
    /Existing Surviving Canonical Nodes\s*\(\d+\):\n([\s\S]*?)(?:\n\s*\n|$)/.exec(ctx.fullText);
  if (existingNodeSectionMatch) {
    const nLineRx = /^-\s*\[([^\]]+)\]\s*"([^"]+)"/gm;
    let m: RegExpExecArray | null;
    while ((m = nLineRx.exec(existingNodeSectionMatch[1])) !== null) {
      existingNodeIdByNormName.set(m[2].trim().toLowerCase(), m[1].trim());
    }
  }

  const batchSlices: Array<{ sliceId: string; sourceId: string }> = [];
  const batchSlicesMatch = /Focused Slices Batch\s*\(\d+\):\n([\s\S]*)$/.exec(ctx.fullText);
  if (batchSlicesMatch) {
    const slLineRx = /^-\s*Slice\s*\[([^\]]+)\]\s*\(sourceId=([^,\s)]+)/gm;
    let m: RegExpExecArray | null;
    while ((m = slLineRx.exec(batchSlicesMatch[1])) !== null) {
      batchSlices.push({ sliceId: m[1].trim(), sourceId: m[2].trim() });
    }
  }

  const fallbackSlices =
    batchSlices.length > 0
      ? batchSlices
      : ctx.sliceIds.map((id, idx) => ({
          sliceId: id,
          sourceId: ctx.sourceIds[idx % ctx.sourceIds.length] ?? 'SRC-01',
        }));

  const sl0Obj = fallbackSlices[0] ?? { sliceId: 'SLC-01', sourceId: 'SRC-01' };
  const slCrossObj =
    fallbackSlices.find((s) => s.sourceId !== sl0Obj.sourceId) ??
    fallbackSlices[1] ??
    sl0Obj;

  const sl0 = sl0Obj.sliceId;
  const src0 = sl0Obj.sourceId;
  const sl1 = slCrossObj.sliceId;
  const src1 = slCrossObj.sourceId;

  const effectiveEntityTypes =
    parsedEntityTypes.length > 0
      ? parsedEntityTypes
      : ctx.entityTypeIds.map((id) => ({ id, name: id }));

  const findTypeByHint = (rx: RegExp, fallbackIdx: number): { id: string; name: string } =>
    effectiveEntityTypes.find((et) => rx.test(`${et.id} ${et.name}`)) ??
    effectiveEntityTypes[Math.min(fallbackIdx, effectiveEntityTypes.length - 1)] ?? {
      id: 'ET-ASSET',
      name: 'GridAsset',
    };

  const isIncrementalMode = /Extraction Mode:\s*incremental/i.test(ctx.fullText);

  if (isIncrementalMode && effectiveEntityTypes.length <= 2 && existingNodeIdByNormName.size > 0) {
    const customEt = effectiveEntityTypes[0]!;
    const secondEt = effectiveEntityTypes[effectiveEntityTypes.length - 1]!;
    const incMentions: Array<Record<string, unknown>> = [
      {
        id: 'node-custom-instance-1',
        mentionTempId: 'ent-inc-1',
        tempId: 'ent-inc-1',
        surfaceName: `${customEt.name} Field Observation`,
        canonicalName: `${customEt.name} Field Observation`,
        name: `${customEt.name} Field Observation`,
        aliases: [ctx.primaryKeyword],
        entityTypeId: customEt.id,
        primaryTypeId: customEt.id,
        typeId: customEt.id,
        matchedExistingNodeId: null,
        sourceId: src0,
        sliceId: sl0,
        sliceIds: [sl0],
        sourceIds: [src0],
        locator: 'Page 1 · Clause 4.2',
        excerpt: `Grounded field instance of ${customEt.name} (${ctx.primaryKeyword}) observed during nocturnal audit.`,
        rationale: `Incremental extraction for custom entity dimension ${customEt.name}.`,
        description: `Field instance of ${customEt.name}.`,
        confidence: 0.93,
        status: 'verified',
      },
    ];

    const incTriples: Array<Record<string, unknown>> = [];
    if (parsedRelationTypes.length > 0) {
      const rt = parsedRelationTypes[0]!;
      let fromRef = 'ent-inc-1';
      let toRef = 'ent-inc-1';
      if (rt.fromTypeId !== customEt.id) {
        incMentions.push({
          id: 'node-custom-instance-2',
          mentionTempId: 'ent-inc-2',
          tempId: 'ent-inc-2',
          surfaceName: `${secondEt.name} Linked Target`,
          canonicalName: `${secondEt.name} Linked Target`,
          name: `${secondEt.name} Linked Target`,
          aliases: [],
          entityTypeId: rt.fromTypeId,
          primaryTypeId: rt.fromTypeId,
          typeId: rt.fromTypeId,
          matchedExistingNodeId: null,
          sourceId: src1,
          sliceId: sl1,
          sliceIds: [sl1],
          sourceIds: [src1],
          locator: '00:05–00:11',
          excerpt: `Corroborated endpoint for ${rt.name}.`,
          rationale: 'Endpoint mention for incremental relation.',
          description: 'Endpoint instance for custom relation.',
          confidence: 0.91,
          status: 'verified',
        });
        fromRef = 'ent-inc-2';
      } else if (rt.toTypeId !== customEt.id) {
        incMentions.push({
          id: 'node-custom-instance-2',
          mentionTempId: 'ent-inc-2',
          tempId: 'ent-inc-2',
          surfaceName: 'Wall Relay Cabinet R-04',
          canonicalName: 'Wall Relay Cabinet R-04',
          name: 'Wall Relay Cabinet R-04',
          aliases: ['Relay Cabinet R-04', 'R-04'],
          entityTypeId: rt.toTypeId,
          primaryTypeId: rt.toTypeId,
          typeId: rt.toTypeId,
          matchedExistingNodeId:
            existingNodeIdByNormName.get('wall relay cabinet r-04') ?? null,
          sourceId: src1,
          sliceId: sl1,
          sliceIds: [sl1],
          sourceIds: [src1],
          locator: '00:05–00:11',
          excerpt: 'Wall Relay Cabinet R-04 affected by custom dimension.',
          rationale: 'Links custom dimension to existing hardware asset.',
          description: 'Corner electrical relay cabinet.',
          confidence: 0.94,
          status: 'verified',
        });
        toRef = 'ent-inc-2';
      }
      if (fromRef !== toRef) {
        incTriples.push({
          id: 'REL-EXT-INC-01',
          relationTypeId: rt.id,
          fromRef,
          toRef,
          fromNodeId: 'node-custom-instance-1',
          toNodeId: 'node-relay-r04',
          fromEntityName: String(incMentions[0]!.canonicalName),
          toEntityName: String(incMentions[incMentions.length - 1]!.canonicalName),
          fromName: String(incMentions[0]!.canonicalName),
          toName: String(incMentions[incMentions.length - 1]!.canonicalName),
          fromTempId: fromRef,
          toTempId: toRef,
          sourceIds: [src0],
          sliceIds: [sl0],
          sliceId: sl0,
          sourceId: src0,
          evidenceNote: `Observed ${rt.name} relation in curated slice [${sl0}].`,
          confidence: 0.92,
          status: 'verified',
          trustTier: 'routine',
          edgeNature: 'observed',
          judgmentReason: null,
        });
      }
    }

    return {
      entities: incMentions,
      canonicalNodes: incMentions,
      nodes: incMentions,
      mentions: incMentions,
      entityMentions: incMentions,
      observedTriples: incTriples,
      relations: incTriples,
      triples: incTriples,
      relationTriples: incTriples,
      summary: `Extracted ${incMentions.length} incremental entity mentions and ${incTriples.length} observed triples.`,
    };
  }

  const assetEt = findTypeByHint(/asset|component|hardware|device|equipment|sensor/i, 0);
  const placeEt = findTypeByHint(/corridor|place|site|zone|location|ward/i, 1);
  const conditionEt = findTypeByHint(/condition|incident|hazard|fault|event|symptom/i, 2);
  const recordEt = findTypeByHint(/record|ticket|log|document|chart/i, 3);
  const lastEt = effectiveEntityTypes[effectiveEntityTypes.length - 1] ?? assetEt;

  const entities: Array<Record<string, unknown>> = [
    {
      id: 'node-relay-r04',
      mentionTempId: 'ent-1',
      tempId: 'ent-1',
      surfaceName: 'Relay Cabinet R-04',
      canonicalName: 'Wall Relay Cabinet R-04',
      name: 'Wall Relay Cabinet R-04',
      aliases: ['Relay Cabinet R-04', 'Breaker Box R-04', 'R-04'],
      entityTypeId: assetEt.id,
      primaryTypeId: assetEt.id,
      typeId: assetEt.id,
      matchedExistingNodeId:
        existingNodeIdByNormName.get('wall relay cabinet r-04') ?? null,
      sourceId: src0,
      sliceId: sl0,
      sliceIds: sl1 !== sl0 ? [sl0, sl1] : [sl0],
      sourceIds: src1 !== src0 ? [src0, src1] : [src0],
      locator: 'Page 1 · Clause 4.2',
      excerpt: 'Wall Relay Cabinet R-04 dusk contactor block left untested during daytime maintenance.',
      rationale: 'Co-referenced across maintenance PDF footnote and night patrol acoustic recording.',
      description: 'Corner electrical enclosure housing LED driver and dusk contactor for Lamp #07.',
      confidence: 0.95,
      status: 'verified',
    },
  ];

  // Emit cross-slice / cross-modal co-reference mention of R-04 when >= 2 slices exist
  if (sl1 !== sl0) {
    entities.push({
      id: 'node-relay-r04-audio',
      mentionTempId: 'ent-1b',
      tempId: 'ent-1b',
      surfaceName: 'Wall Relay Cabinet R-04',
      canonicalName: 'Wall Relay Cabinet R-04',
      name: 'Wall Relay Cabinet R-04',
      aliases: ['Relay Cabinet R-04', 'R-04'],
      entityTypeId: assetEt.id,
      primaryTypeId: assetEt.id,
      typeId: assetEt.id,
      matchedExistingNodeId:
        existingNodeIdByNormName.get('wall relay cabinet r-04') ?? null,
      sourceId: src1,
      sliceId: sl1,
      sliceIds: [sl1],
      sourceIds: [src1],
      locator: '00:05–00:11',
      excerpt: 'Repeated 0.1 Hz metallic relay clicking inside Wall Relay Cabinet R-04.',
      rationale: 'Cross-modal acoustic/field mention co-referencing Wall Relay Cabinet R-04.',
      description: 'Corner electrical enclosure housing LED driver and dusk contactor for Lamp #07.',
      confidence: 0.94,
      status: 'verified',
    });
  }

  entities.push(
    {
      id: 'node-east-alley',
      mentionTempId: 'ent-2',
      tempId: 'ent-2',
      surfaceName: 'East Alley Junction',
      canonicalName: 'East Alley Junction',
      name: 'East Alley Junction',
      aliases: ['East Alley', 'East Alley Corner'],
      entityTypeId: placeEt.id,
      primaryTypeId: placeEt.id,
      typeId: placeEt.id,
      matchedExistingNodeId:
        existingNodeIdByNormName.get('east alley junction') ?? null,
      sourceId: src0,
      sliceId: sl0,
      sliceIds: [sl0],
      sourceIds: [src0],
      locator: 'Page 1 · #WO-612',
      excerpt: 'Lamp #07 and Wall Relay Cabinet R-04 at East Alley Junction.',
      rationale: 'Explicitly named spatial locus across curated field slices.',
      description: 'Primary pedestrian alley threshold experiencing post-repair nocturnal outage.',
      confidence: 0.96,
      status: 'verified',
    },
    {
      id: 'node-blackout',
      mentionTempId: 'ent-3',
      tempId: 'ent-3',
      surfaceName: 'Post-Repair Darkness',
      canonicalName: 'Post-Repair Darkness',
      name: 'Post-Repair Darkness',
      aliases: ['Nocturnal Blackout', 'Unlit Threshold'],
      entityTypeId: conditionEt.id,
      primaryTypeId: conditionEt.id,
      typeId: conditionEt.id,
      matchedExistingNodeId:
        existingNodeIdByNormName.get('post-repair darkness') ?? null,
      sourceId: src1,
      sliceId: sl1,
      sliceIds: [sl1],
      sourceIds: [src1],
      locator: '00:00–00:05',
      excerpt: 'Luminaire #07 remains dark at 0.4 lux after daytime repair closure.',
      rationale: 'Observed nocturnal outage condition across field slices.',
      description: 'Persistent nighttime blackout beneath Lamp #07 despite daytime closure.',
      confidence: 0.94,
      status: 'verified',
    },
    {
      id: 'node-wo-612',
      mentionTempId: 'ent-4',
      tempId: 'ent-4',
      surfaceName: 'Work Order #WO-612',
      canonicalName: 'Work Order #WO-612',
      name: 'Work Order #WO-612',
      aliases: ['#WO-612', 'Ticket WO-612'],
      entityTypeId: recordEt.id,
      primaryTypeId: recordEt.id,
      typeId: recordEt.id,
      matchedExistingNodeId:
        existingNodeIdByNormName.get('work order #wo-612') ?? null,
      sourceId: src0,
      sliceId: sl0,
      sliceIds: [sl0],
      sourceIds: [src0],
      locator: 'Page 1 · Clause 4.2',
      excerpt: 'Work Order #WO-612 closed daytime driver replacement on Lamp #07.',
      rationale: 'Official maintenance closure record grounded in document slice.',
      description: 'Municipal work order recording daytime driver service on Lamp #07.',
      confidence: 0.95,
      status: 'verified',
    },
  );

  const coreTypeIds = new Set([assetEt.id, placeEt.id, conditionEt.id, recordEt.id]);
  if (!coreTypeIds.has(lastEt.id)) {
    const isActorType = /actor|person|resident|commuter|operator|team|staff/i.test(
      `${lastEt.id} ${lastEt.name}`,
    );
    const focusedEvidence = ctx.fullText.split(/^Focused Slices Batch\b/m, 2)[1] ?? '';
    const mentionsResidentLin = isActorType && /\bResident Lin\b/i.test(focusedEvidence);
    const actorName = mentionsResidentLin ? 'Resident Lin' : 'Field Participant';
    const fifthName = isActorType ? actorName : `${ctx.primaryKeyword} Observation`;
    const actorId = mentionsResidentLin ? 'node-lin' : 'node-field-participant';
    entities.push({
      id: isActorType ? actorId : 'node-custom-instance',
      mentionTempId: 'ent-5',
      tempId: 'ent-5',
      surfaceName: fifthName,
      canonicalName: fifthName,
      name: fifthName,
      aliases: isActorType ? [] : [ctx.primaryKeyword],
      entityTypeId: lastEt.id,
      primaryTypeId: lastEt.id,
      typeId: lastEt.id,
      matchedExistingNodeId:
        existingNodeIdByNormName.get(fifthName.toLowerCase()) ?? null,
      sourceId: src1,
      sliceId: sl1,
      sliceIds: [sl1],
      sourceIds: [src1],
      locator: '00:05–00:11',
      excerpt: isActorType
        ? `${actorName} appears in the focused field observations.`
        : `Direct field observation of ${ctx.primaryKeyword} linked to nocturnal darkness.`,
      rationale: 'Grounded instance extracted for active target entity dimension.',
      description: `Grounded field instance for ${fifthName}.`,
      confidence: 0.92,
      status: 'verified',
    });
  }

  // Match target relation Domain -> Range against emitted mentions
  const mentionByType = new Map<string, Record<string, unknown>>();
  for (const ent of entities) {
    const tId = String(ent.entityTypeId);
    if (!mentionByType.has(tId)) {
      mentionByType.set(tId, ent);
    }
  }

  const triples: Array<Record<string, unknown>> = [];
  if (parsedRelationTypes.length > 0) {
    const preferredLocated =
      parsedRelationTypes.find(
        (rt) =>
          mentionByType.has(rt.fromTypeId) &&
          mentionByType.has(rt.toTypeId) &&
          mentionByType.get(rt.fromTypeId)!.mentionTempId !==
            mentionByType.get(rt.toTypeId)!.mentionTempId &&
          /locat|mount|situat|at\b/i.test(rt.name),
      ) ??
      parsedRelationTypes.find(
        (rt) =>
          mentionByType.has(rt.fromTypeId) &&
          mentionByType.has(rt.toTypeId) &&
          mentionByType.get(rt.fromTypeId)!.mentionTempId !==
            mentionByType.get(rt.toTypeId)!.mentionTempId,
      );

    if (preferredLocated) {
      const mFrom = mentionByType.get(preferredLocated.fromTypeId)!;
      const mTo = mentionByType.get(preferredLocated.toTypeId)!;
      triples.push({
        id: 'REL-EXT-01',
        relationTypeId: preferredLocated.id,
        fromRef: String(mFrom.mentionTempId),
        toRef: String(mTo.mentionTempId),
        fromNodeId: String(mFrom.id),
        toNodeId: String(mTo.id),
        fromEntityName: String(mFrom.canonicalName),
        toEntityName: String(mTo.canonicalName),
        fromName: String(mFrom.canonicalName),
        toName: String(mTo.canonicalName),
        fromTempId: String(mFrom.mentionTempId),
        toTempId: String(mTo.mentionTempId),
        sourceIds: src1 !== src0 ? [src0, src1] : [src0],
        sliceIds: sl1 !== sl0 ? [sl0, sl1] : [sl0],
        sliceId: sl0,
        sourceId: src0,
        evidenceNote: `${String(mFrom.canonicalName)} is grounded with ${String(mTo.canonicalName)} across curated slices.`,
        confidence: 0.94,
        status: 'verified',
        trustTier: 'routine',
        edgeNature: 'observed',
        judgmentReason: null,
      });
    }
  }

  if (triples.length === 0) {
    const rt0 = ctx.relationTypeIds[0] ?? 'RT-LOCATED';
    triples.push({
      id: 'REL-EXT-01',
      relationTypeId: rt0,
      fromRef: 'ent-1',
      toRef: 'ent-2',
      fromNodeId: 'node-relay-r04',
      toNodeId: 'node-east-alley',
      fromEntityName: 'Wall Relay Cabinet R-04',
      toEntityName: 'East Alley Junction',
      fromName: 'Wall Relay Cabinet R-04',
      toName: 'East Alley Junction',
      fromTempId: 'ent-1',
      toTempId: 'ent-2',
      sourceIds: src1 !== src0 ? [src0, src1] : [src0],
      sliceIds: sl1 !== sl0 ? [sl0, sl1] : [sl0],
      sliceId: sl0,
      sourceId: src0,
      evidenceNote: 'Relay Cabinet R-04 is mounted at East Alley Junction beside Pole #07.',
      confidence: 0.94,
      status: 'verified',
      trustTier: 'routine',
      edgeNature: 'observed',
      judgmentReason: null,
    });
  }

  return {
    entities,
    canonicalNodes: entities,
    nodes: entities,
    mentions: entities,
    entityMentions: entities,
    observedTriples: triples,
    relations: triples,
    triples,
    relationTriples: triples,
    summary: `Extracted ${entities.length} grounded entity mentions and ${triples.length} observed relation triples.`,
  };
}

function buildBlueprintE_EpistemicAuditor(ctx: PromptContext): Record<string, unknown> {
  // Parse Governed Canonical Nodes, Available Directed Relation Types & DISMISSED LEADS when present
  const governedNodes: Array<{ id: string; name: string; typeId: string }> = [];
  const govNodesMatch = /Governed Canonical Nodes\s*\(\d+\):\n([\s\S]*?)(?:\n\s*\n|$)/.exec(
    ctx.fullText,
  );
  if (govNodesMatch) {
    const nRx = /^-\s*\[([^\]]+)\]\s*"([^"]+)"\s*\(type=([^,)\s]+)/gm;
    let m: RegExpExecArray | null;
    while ((m = nRx.exec(govNodesMatch[1])) !== null) {
      governedNodes.push({ id: m[1].trim(), name: m[2].trim(), typeId: m[3].trim() });
    }
  }

  const directedRels: Array<{ id: string; name: string; fromTypeId: string; toTypeId: string }> = [];
  const relsMatch = /Available Directed Relation Types\s*\(\d+\):\n([\s\S]*?)(?:\n\s*\n|$)/.exec(
    ctx.fullText,
  );
  if (relsMatch) {
    const rRx =
      /^-\s*\[([^\]]+)\]\s*([^\s(]+)[^\n:]*:\s*([A-Za-z0-9_:-]+)\s*->\s*([A-Za-z0-9_:-]+)/gm;
    let m: RegExpExecArray | null;
    while ((m = rRx.exec(relsMatch[1])) !== null) {
      directedRels.push({
        id: m[1].trim(),
        name: m[2].trim(),
        fromTypeId: m[3].trim(),
        toTypeId: m[4].trim(),
      });
    }
  }

  const dismissedSemKeys = new Set<string>();
  const dismissedMatch = /DISMISSED LEADS[^\n]*:\n([\s\S]*?)(?:\n\s*\n|$)/.exec(ctx.fullText);
  if (dismissedMatch) {
    const dRx = /^-\s*([^\s\n(]+\|[^\s\n(]+\|[^\s\n(]+)/gm;
    let m: RegExpExecArray | null;
    while ((m = dRx.exec(dismissedMatch[1])) !== null) {
      dismissedSemKeys.add(m[1].trim());
    }
  }

  const pickAlignedTripleEndpoints = (
    preferredRelRx: RegExp,
    fallbackFrom: string,
    fallbackTo: string,
    fallbackRel: string,
    avoidKey?: string,
  ): { fromNodeId: string; toNodeId: string; relationTypeId: string } | null => {
    if (governedNodes.length >= 2 && directedRels.length >= 1) {
      const sortedRels = [...directedRels].sort(
        (a, b) =>
          (preferredRelRx.test(`${b.id} ${b.name}`) ? 1 : 0) -
          (preferredRelRx.test(`${a.id} ${a.name}`) ? 1 : 0),
      );
      for (const rt of sortedRels) {
        for (const fn of governedNodes) {
          if (fn.typeId !== rt.fromTypeId) continue;
          for (const tn of governedNodes) {
            if (tn.id === fn.id || tn.typeId !== rt.toTypeId) continue;
            const semKey = `${fn.id}|${rt.id}|${tn.id}`;
            const revKey = `${tn.id}|${rt.id}|${fn.id}`;
            if (dismissedSemKeys.has(semKey) || dismissedSemKeys.has(revKey)) continue;
            if (avoidKey && semKey === avoidKey) continue;
            return { fromNodeId: fn.id, toNodeId: tn.id, relationTypeId: rt.id };
          }
        }
      }
      return null;
    }
    const semKey = `${fallbackFrom}|${fallbackRel}|${fallbackTo}`;
    if (dismissedSemKeys.has(semKey)) return null;
    return { fromNodeId: fallbackFrom, toNodeId: fallbackTo, relationTypeId: fallbackRel };
  };

  const focusedSliceIds: string[] = [];
  const firstSliceBySource = new Map<string, string>();
  const focusedSecMatch = /Focused Empirical Slices\s*\(\d+\):\n([\s\S]*)$/.exec(ctx.fullText);
  if (focusedSecMatch) {
    const fRx = /^-\s*\[([^\]]+)\](?: \(source=([^\s)]+))?/gm;
    let m: RegExpExecArray | null;
    while ((m = fRx.exec(focusedSecMatch[1])) !== null) {
      const sliceId = m[1].trim();
      focusedSliceIds.push(sliceId);
      if (m[2] && !firstSliceBySource.has(m[2])) firstSliceBySource.set(m[2], sliceId);
    }
  }

  const n0 = ctx.nodeIds[0] ?? 'node-blackout';
  const n1 = ctx.nodeIds[1] ?? 'node-wo-612';
  const n2 = ctx.nodeIds[2] ?? n0;
  const sls =
    focusedSliceIds.length > 0 ? focusedSliceIds.slice(0, 2) : ctx.sliceIds.slice(0, 2);
  const tensionSliceIds = firstSliceBySource.size > 0
    ? [...firstSliceBySource.values()].slice(0, 2)
    : sls;
  const srcs = ctx.sourceIds.slice(0, 2);

  const defaultTensionRel =
    ctx.relationTypeIds.find((id) => /contradict|invalidat|conflict/i.test(id)) ??
    ctx.relationTypeIds[0] ??
    'RT-CONTRADICTS';
  const defaultCauseRel =
    ctx.relationTypeIds.find((id) => /cause|trigger|fault|impact/i.test(id)) ??
    ctx.relationTypeIds[Math.min(1, ctx.relationTypeIds.length - 1)] ??
    'RT-CAUSES';

  const inferredList: Array<Record<string, unknown>> = [];
  const tensionPicked = pickAlignedTripleEndpoints(
    /contradict|invalidat|conflict|mismatch|tension/i,
    n0,
    n1,
    defaultTensionRel,
  );
  let tensionKey: string | undefined;
  if (tensionPicked && tensionSliceIds.length === 2) {
    tensionKey = `${tensionPicked.fromNodeId}|${tensionPicked.relationTypeId}|${tensionPicked.toNodeId}`;
    inferredList.push({
      id: 'REL-AUD-TENSION-1',
      relationTypeId: tensionPicked.relationTypeId,
      fromNodeId: tensionPicked.fromNodeId,
      toNodeId: tensionPicked.toNodeId,
      sourceIds: srcs,
      sliceIds: tensionSliceIds,
      evidenceNote: 'Daytime ticket closure log conflicts with nighttime field darkness evidence.',
      confidence: 0.93,
      status: 'suggested',
      trustTier: 'high_stakes',
      edgeNature: 'tension',
      judgmentReason:
        'Cross-source temporal polarity conflict between daytime log and 22:15 field check.',
    });
  }

  const hypPicked = pickAlignedTripleEndpoints(
    /cause|trigger|fault|impact|lead|induc/i,
    n2,
    n0 === n2 ? n1 : n0,
    defaultCauseRel,
    tensionKey,
  );
  if (hypPicked) {
    inferredList.push({
      id: 'REL-AUD-HYP-1',
      relationTypeId: hypPicked.relationTypeId,
      fromNodeId: hypPicked.fromNodeId,
      toNodeId: hypPicked.toNodeId,
      sourceIds: srcs,
      sliceIds: sls,
      evidenceNote:
        'Unlatched 0.1 Hz dusk relay chatter plausibly causes intermittent nocturnal blackout.',
      confidence: 0.89,
      status: 'suggested',
      trustTier: 'high_stakes',
      edgeNature: 'hypothesis',
      judgmentReason:
        'Causal mechanism inferred from footnote disclaimer and acoustic click interval.',
    });
  }

  const relatedTarget = ctx.edgeIds[0] ?? ctx.nodeIds[0] ?? null;
  const evidenceGaps = [
    {
      id: 'gap-audit-1',
      gapKind: 'isolated_claim',
      label: 'Inspect Interior Contactor Block',
      detail: 'Single-source acoustic cue at R-04 requires close-up interior terminal photo.',
      actionType: 'open_add_source',
      payload: 'modal',
      suggestedPresetId: null,
      relatedNodeOrEdgeId: relatedTarget,
    },
    {
      id: 'gap-audit-2',
      gapKind: 'unreviewed_lead',
      label: 'Cross-Check Nocturnal Tension Lead',
      detail: 'Verify timestamped lux meter reading against daytime ticket sign-off.',
      actionType: 'review_lead',
      payload: ctx.edgeIds[0] ?? 'REL-05',
      suggestedPresetId: null,
      relatedNodeOrEdgeId: relatedTarget,
    },
  ];

  const auditSummary =
    'Identified cross-source epistemic tension, causal mechanism hypothesis, and actionable field evidence gaps.';

  return {
    triples: inferredList,
    inferredTriples: inferredList,
    relations: inferredList,
    tensions: inferredList.filter((t) => t.edgeNature === 'tension'),
    hypotheses: inferredList.filter((t) => t.edgeNature === 'hypothesis'),
    isolatedClaimNodeIds: ctx.nodeIds.slice(0, 1),
    brokenChainNotes: [
      'Unverified dusk contactor state between daytime closure and nocturnal outage.',
    ],
    evidenceGaps,
    gaps: evidenceGaps,
    replyText: auditSummary,
    summary: auditSummary,
  };
}

function resolveTargetNodesFromCommand(
  commandText: string,
  ctx: PromptContext,
  explicitHintObj: Record<string, unknown> | null,
): {
  primaryNodeId: string;
  secondaryNodeId: string;
  explicitCommandNodeIds: string[];
} {
  const cmdLower = commandText.toLowerCase();
  const explicitIds = extractRegexMatches(
    commandText,
    /\b(?:node-[A-Za-z0-9_-]+|cn-[A-Za-z0-9_-]+|cn_[A-Za-z0-9_-]+)\b/g,
  );
  if (explicitIds.length >= 2) {
    return {
      primaryNodeId: explicitIds[0],
      secondaryNodeId: explicitIds[1],
      explicitCommandNodeIds: explicitIds,
    };
  }

  if (explicitIds.length === 1) {
    const escaped = explicitIds[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const idCount = (commandText.match(new RegExp(`\\b${escaped}\\b`, 'g')) ?? []).length;
    if (idCount >= 2) {
      return {
        primaryNodeId: explicitIds[0],
        secondaryNodeId: explicitIds[0],
        explicitCommandNodeIds: explicitIds,
      };
    }
  }

  // Match named nodes sorted by appearance order in `commandText`!
  const matchedByPos: Array<{ pos: number; id: string }> = [];
  for (const item of ctx.namedNodes) {
    const pos = cmdLower.indexOf(item.name.toLowerCase());
    if (pos >= 0 && !matchedByPos.some((m) => m.id === item.id)) {
      matchedByPos.push({ pos, id: item.id });
    }
  }

  // Bilingual alias hints for Case #04
  const bilingualMap: Array<[RegExp, string]> = [
    [/east\s*alley|东巷/i, 'node-east-alley'],
    [/south\s*street|南街/i, 'node-south-street'],
    [/resident\s*lin|commuter\s*lin|林居民|居民林/i, 'node-lin'],
    [/lamp\s*#?07|pole\s*#?07|luminaire\s*#?07|7号灯|路灯/i, 'node-lamp-07'],
    [/relay|r-?04|继电器|配电箱/i, 'node-relay-r04'],
    [/wo-?612|work\s*order|工单/i, 'node-wo-612'],
    [/darkness|blackout|黑暗|熄灭/i, 'node-blackout'],
  ];
  for (const [rx, candidateId] of bilingualMap) {
    const m = rx.exec(commandText);
    if (
      m &&
      ctx.nodeIds.includes(candidateId) &&
      !matchedByPos.some((x) => x.id === candidateId)
    ) {
      matchedByPos.push({ pos: m.index, id: candidateId });
    }
  }

  matchedByPos.sort((a, b) => a.pos - b.pos);
  const matchedNamed = matchedByPos.map((x) => x.id);

  const hintTargetNode =
    typeof explicitHintObj?.targetNodeId === 'string' && explicitHintObj.targetNodeId.trim()
      ? explicitHintObj.targetNodeId.trim()
      : null;
  const hintMergedInto =
    typeof explicitHintObj?.mergedIntoNodeId === 'string' &&
    explicitHintObj.mergedIntoNodeId.trim()
      ? explicitHintObj.mergedIntoNodeId.trim()
      : null;

  const n0 =
    explicitIds[0] ??
    matchedNamed[0] ??
    hintTargetNode ??
    ctx.nodeIds[0] ??
    'node-east-alley';

  // Detect intentional self-merge phrasing like `merge X into X`
  const selfMergeMatch = /\bmerge\s+(.+?)\s+(?:into|with|and)\s+\1\b/i.exec(commandText.trim());
  if (selfMergeMatch) {
    return {
      primaryNodeId: n0,
      secondaryNodeId: n0,
      explicitCommandNodeIds: explicitIds,
    };
  }

  const n1 =
    matchedNamed.find((id) => id !== n0) ??
    (hintMergedInto && hintMergedInto !== n0 ? hintMergedInto : null) ??
    ctx.nodeIds.find((id) => id !== n0) ??
    n0;

  return {
    primaryNodeId: n0,
    secondaryNodeId: n1,
    explicitCommandNodeIds: explicitIds,
  };
}

function findCompatibleGovernanceRelation(
  prompt: string,
  fromNodeId: string,
  toNodeId: string,
): string | null {
  const nodeRosterHead = /^Surviving Canonical Nodes[ \t]*\(\d+\):\n/m.exec(prompt);
  if (!nodeRosterHead) return null;
  const nodeRoster = prompt.slice(nodeRosterHead.index + nodeRosterHead[0].length).split('\n\n', 1)[0];
  const nodeTypes = new Map<string, string>();
  for (const [, id, type] of nodeRoster.matchAll(/^-\s*\[([^\]]+)\].*\(type=([^\s,)]+)/gm)) {
    nodeTypes.set(id, type);
  }
  const fromType = nodeTypes.get(fromNodeId);
  const toType = nodeTypes.get(toNodeId);
  if (!fromType || !toType) return null;

  const relations = /^Shared Relation Types:[ \t]*([^\n]*)/m.exec(prompt)?.[1] ?? '';
  for (const [, id, domain, range] of relations.matchAll(/([^\s,]+):"[^"\n]*"\s*\(([^\s]+)->([^\s)]+)\)/g)) {
    if (domain === fromType && range === toType) return id;
  }
  return null;
}

function buildBlueprintF_GraphCurator(ctx: PromptContext): Record<string, unknown> {
  const cmdMatch = /^[ \t]*Researcher Command\s*:\s*(.+)$/im.exec(ctx.fullText);
  const instrMatch = /^[ \t]*Instruction\s*:\s*(.+)$/im.exec(ctx.fullText);
  const explicitHintMatch = /^[ \t]*Explicit Hint\s*:\s*(\{[^\n]+\})/im.exec(ctx.fullText);

  let explicitHintObj: Record<string, unknown> | null = null;
  if (explicitHintMatch) {
    try {
      explicitHintObj = JSON.parse(explicitHintMatch[1]) as Record<string, unknown>;
    } catch {
      explicitHintObj = null;
    }
  }

  const commandText = (
    cmdMatch
      ? cmdMatch[1]
      : instrMatch
        ? instrMatch[1]
        : (ctx.researcherDirective ?? ctx.userPromptTail)
  ).trim();

  // Extract inventory node/edge IDs from `[id]` roster lines when structured inventory is present
  const hasStructuredInventory = /Surviving Canonical Nodes\s*\(\d+\):/i.test(ctx.fullText);
  const inventoryNodeIds = new Set<string>(
    extractRegexMatches(
      ctx.fullText,
      /-\s*\[((?:node|cn)[-_][A-Za-z0-9_-]+)\]/g,
    ).map((m) => m.replace(/^-\s*\[|\]$/g, '')),
  );
  const inventoryEdgeIds = new Set<string>(
    extractRegexMatches(
      ctx.fullText,
      /-\s*\[((?:REL|rel|triple|edge)[-_][A-Za-z0-9_-]+)\]/g,
    ).map((m) => m.replace(/^-\s*\[|\]$/g, '')),
  );

  const { primaryNodeId, secondaryNodeId, explicitCommandNodeIds } =
    resolveTargetNodesFromCommand(commandText, ctx, explicitHintObj);

  const explicitEdgeIds = extractRegexMatches(
    commandText,
    /\b(?:REL-[A-Za-z0-9_-]+|rel-[A-Za-z0-9_-]+|triple-[A-Za-z0-9_-]+|edge-[A-Za-z0-9_-]+|rel_[A-Za-z0-9_-]+)\b/g,
  );

  // Detect nonexistent / ghost / phantom / ambiguous target requests in negative tests
  const hasMissingExplicitEdge =
    explicitEdgeIds.length > 0 &&
    ((hasStructuredInventory && !inventoryEdgeIds.has(explicitEdgeIds[0])) ||
      /(?:nonexistent|ghost|phantom|missing|unknown)/i.test(explicitEdgeIds[0]));
  const hasMissingExplicitNode =
    explicitCommandNodeIds.length > 0 &&
    explicitCommandNodeIds.some(
      (nid) =>
        (hasStructuredInventory && !inventoryNodeIds.has(nid)) ||
        /(?:nonexistent|ghost|phantom|missing|unknown)/i.test(nid),
    );
  const hasProseAmbiguousOrMissing =
    explicitCommandNodeIds.length === 0 &&
    explicitEdgeIds.length === 0 &&
    /\b(?:nonexistent|ghost|phantom|unknown\s+(?:node|edge|entity)|ambiguous)\b|(?:不存在|未知节点|未知关系)/i.test(
      commandText,
    );

  const targetNeedsClarification =
    hasMissingExplicitEdge || hasMissingExplicitNode || hasProseAmbiguousOrMissing;

  const targetEdgeId =
    explicitEdgeIds[0] ??
    (typeof explicitHintObj?.targetEdgeId === 'string' && explicitHintObj.targetEdgeId.trim()
      ? explicitHintObj.targetEdgeId.trim()
      : null) ??
    ctx.edgeIds.find((id) => id === 'REL-06' || id === 'REL-05' || /aud|hyp|ten/i.test(id)) ??
    ctx.edgeIds[ctx.edgeIds.length - 1] ??
    'REL-06';

  let overrideKind: UserGraphOverrideKind = 'rename_node';
  let newName: string | null = null;
  let newEntityTypeId: string | null = null;
  let edgeNature: 'observed' | 'tension' | 'hypothesis' | null = null;

  const hintOpKind =
    typeof explicitHintObj?.operationKind === 'string' ? explicitHintObj.operationKind : null;

  if (
    /\b(merge|combine|unify)\b/i.test(commandText) ||
    /(合并|归并)/.test(commandText) ||
    hintOpKind === 'merge_node' ||
    hintOpKind === 'merge_nodes'
  ) {
    overrideKind = 'merge_node';
  } else if (
    /\b(delete\s+edge|remove\s+edge|dismiss|drop\s+(?:the\s+)?(?:hypothesis|tension|edge|link))\b/i.test(
      commandText,
    ) ||
    /(删掉|删除|剔除).*(边|关系|虚线|假设|张力)/.test(commandText) ||
    hintOpKind === 'delete_edge'
  ) {
    overrideKind = 'delete_edge';
  } else if (
    /\b(delete\s+node|remove\s+node)\b/i.test(commandText) ||
    /(删除节点|移除节点)/.test(commandText) ||
    hintOpKind === 'delete_node'
  ) {
    overrideKind = 'delete_node';
  } else if (
    /\b(promote|confirm|mark\s+as\s+observed|set.*edge.*nature|convert.*observed)\b/i.test(
      commandText,
    ) ||
    /(改为已确认|转为实线|确认为事实|采信)/.test(commandText) ||
    hintOpKind === 'set_edge_nature'
  ) {
    overrideKind = 'set_edge_nature';
    edgeNature = /\btension\b/i.test(commandText)
      ? 'tension'
      : /\bhypothesis\b/i.test(commandText)
        ? 'hypothesis'
        : 'observed';
  } else if (
    /\b(retype|reclassify|change\s+(?:entity\s+)?type|move\s+to\s+type)\b/i.test(commandText) ||
    /(改归|改为.*类别|修改.*类型)/.test(commandText) ||
    hintOpKind === 'retype_node'
  ) {
    overrideKind = 'retype_node';
    const explicitEt = extractRegexMatches(
      commandText,
      /\b(?:ET-[A-Za-z0-9_-]+|et-[A-Za-z0-9_-]+)\b/g,
    )[0];
    const matchedNamedEt = ctx.namedEntityTypes.find((et) =>
      commandText.toLowerCase().includes(et.name.toLowerCase()),
    )?.id;
    newEntityTypeId =
      explicitEt ??
      matchedNamedEt ??
      ctx.entityTypeIds[ctx.entityTypeIds.length - 1] ??
      'ET-RECORD';
  } else if (
    /\b(add\s+edge|connect|create\s+relation|link)\b/i.test(commandText) ||
    /(新增关系|添加边|连接)/.test(commandText) ||
    hintOpKind === 'add_edge'
  ) {
    overrideKind = 'add_edge';
    edgeNature = 'observed';
  } else {
    overrideKind = 'rename_node';
    const quotedRename =
      /(?:rename\s+.+?\s+to|重命名为|改名为)\s*["'「『“]([^"'」』”\n]+)["'」』”]/i.exec(
        commandText,
      );
    const bareRename =
      /(?:rename\s+.+?\s+to|重命名为|改名为)\s+([^"'」”\n.]+?)(?:\s*$|\.)/i.exec(commandText);
    newName = quotedRename
      ? quotedRename[1].trim()
      : bareRename
        ? bareRename[1].trim()
        : 'East Alley Primary Node';
  }

  const explicitRelInCmd = extractRegexMatches(
    commandText,
    /\b(?:RT-[A-Za-z0-9_-]+|rt-[A-Za-z0-9_-]+)\b/g,
  )[0];
  const explicitRelInHint = typeof explicitHintObj?.relationTypeId === 'string'
    ? explicitHintObj.relationTypeId.trim() || null
    : null;
  const addEdgeRelType = overrideKind === 'add_edge'
    ? explicitRelInHint ?? explicitRelInCmd ?? (hasStructuredInventory
      ? findCompatibleGovernanceRelation(ctx.fullText, primaryNodeId, secondaryNodeId)
      : ctx.relationTypeIds[0] ?? 'RT-LOCATED')
    : null;
  const citedSlices = overrideKind === 'add_edge'
    ? extractRegexMatches(commandText, /\b(?:SLC-|slc-|slice-|slc_)[A-Za-z0-9_-]+\b/g)
    : [];

  const targetNodeVal =
    overrideKind === 'merge_node' ||
    overrideKind === 'rename_node' ||
    overrideKind === 'retype_node' ||
    overrideKind === 'delete_node'
      ? primaryNodeId
      : null;
  const targetEdgeVal =
    overrideKind === 'delete_edge' || overrideKind === 'set_edge_nature'
      ? targetEdgeId
      : null;

  const singleOp = {
    operationKind: overrideKind,
    overrideKind,
    operation: overrideKind,
    kind: overrideKind,
    action: overrideKind,
    // Strict LlmGovernanceOperationSchema *Ref properties:
    targetNodeRef: targetNodeVal,
    absorbedNodeRefs: overrideKind === 'merge_node' ? [primaryNodeId] : null,
    survivorNodeRef: overrideKind === 'merge_node' ? secondaryNodeId : null,
    newName,
    newEntityTypeRef: overrideKind === 'retype_node' ? newEntityTypeId : null,
    targetEdgeRef: targetEdgeVal,
    fromNodeRef: overrideKind === 'add_edge' ? primaryNodeId : null,
    toNodeRef: overrideKind === 'add_edge' ? secondaryNodeId : null,
    relationTypeRef: addEdgeRelType,
    edgeNature,
    evidenceNote:
      overrideKind === 'add_edge'
        ? `Researcher-curated relation: ${commandText.slice(0, 100)}`
        : null,
    judgmentReason: null,
    sliceIds: citedSlices.length > 0 ? citedSlices : null,
    // Legacy *Id properties for standalone helper/unit schemas:
    targetNodeId: targetNodeVal,
    sourceNodeId: overrideKind === 'merge_node' ? primaryNodeId : null,
    mergedIntoNodeId: overrideKind === 'merge_node' ? secondaryNodeId : null,
    targetEdgeId: targetEdgeVal,
    fromNodeId: overrideKind === 'add_edge' ? primaryNodeId : null,
    toNodeId: overrideKind === 'add_edge' ? secondaryNodeId : null,
    relationTypeId: addEdgeRelType,
    newEntityTypeId,
    status: edgeNature === 'observed' ? 'verified' : null,
    payload: {
      ...(newName ? { newName } : {}),
      ...(newEntityTypeId ? { newEntityTypeId } : {}),
      ...(edgeNature
        ? { edgeNature, status: edgeNature === 'observed' ? 'verified' : 'suggested' }
        : {}),
    },
    reason: `Applied researcher governance instruction: ${commandText.slice(0, 120)}`,
  };

  if (targetNeedsClarification || (overrideKind === 'add_edge' && !addEdgeRelType)) {
    const clarifyMsg = targetNeedsClarification
      ? 'Could not find the specified node or relation in the active knowledge graph; please clarify the exact target.'
      : 'Which relation type should connect these two entities?';
    return {
      ...singleOp,
      needsClarification: true,
      clarificationQuestion: clarifyMsg,
      operations: [],
      actions: [],
      overrides: [],
      replyText: clarifyMsg,
      summary: clarifyMsg,
    };
  }

  const govSummary = `Executed ${overrideKind} governance update and locked override in user_graph_overrides.`;
  return {
    ...singleOp,
    needsClarification: false,
    clarificationQuestion: null,
    operations: [singleOp],
    actions: [singleOp],
    overrides: [singleOp],
    replyText: govSummary,
    summary: govSummary,
  };
}

function buildBlueprintG_GroundedSynthesizer(ctx: PromptContext): Record<string, unknown> {
  const validNodes = ctx.explicitZeroGraph ? [] : ctx.nodeIds.slice(0, 3);
  const validEdges = ctx.explicitZeroGraph ? [] : ctx.edgeIds.slice(0, 3);

  const citedNodesWithHallucination = ctx.injectHallucination
    ? [...validNodes.slice(0, 2), 'node-hallucinated-999']
    : validNodes.slice(0, 2);
  const citedEdgesWithHallucination = ctx.injectHallucination
    ? [...validEdges.slice(0, 2), 'REL-HALLUCINATED-999']
    : validEdges.slice(0, 2);

  // Parse 0-based `TARGET SECTION INDEX(ES) TO REWRITE (0-based): [N]` first, else `targetSectionIndex`, else 1-based `section K` / `第 K 节` -> K - 1
  const zeroBasedHeaderMatch =
    /TARGET SECTION INDEX\(ES\) TO REWRITE \(0-based\)\s*:\s*\[(\d+)/i.exec(ctx.fullText);
  const zeroBasedFieldMatch = /targetSectionIndex["'\s:=]+(\d+)/i.exec(ctx.fullText);
  const reqMatch = /^[ \t]*Researcher Refinement Request\s*:\s*(.+)$/im.exec(ctx.fullText);
  const rewriteFocusText = (
    reqMatch ? reqMatch[1] : (ctx.researcherDirective ?? ctx.userPromptTail)
  ).trim();
  const oneBasedProseMatch = /(?:section\s*(\d+)|第\s*(\d+)\s*节)/i.exec(rewriteFocusText);

  let targetSecIdx = 1;
  let isRewriteDetected = false;
  if (zeroBasedHeaderMatch) {
    targetSecIdx = Math.max(0, Number(zeroBasedHeaderMatch[1]));
    isRewriteDetected = true;
  } else if (zeroBasedFieldMatch) {
    targetSecIdx = Math.max(0, Number(zeroBasedFieldMatch[1]));
    isRewriteDetected = true;
  } else if (oneBasedProseMatch) {
    const rawOneBased = Number(oneBasedProseMatch[1] || oneBasedProseMatch[2]);
    targetSecIdx = Math.max(0, rawOneBased - 1);
    isRewriteDetected = true;
  }

  const rewriteFocus = rewriteFocusText.slice(0, 120);

  const sections = [
    {
      heading: '1. Verified Empirical Grounding (Observed Facts)',
      takeaway: 'Solid-line observed relations establish physical hardware location and detour routes.',
      body: `Verified multi-source observations confirm solid-line relationships across ${validNodes.join(', ') || 'curated workspace entities'}.`,
      citedNodeIds: citedNodesWithHallucination,
      citedEdgeIds: citedEdgesWithHallucination,
    },
    {
      heading: isRewriteDetected
        ? `2. Focused Hardware & Root-Cause Analysis (${ctx.primaryKeyword})`
        : '2. Cross-Source Epistemic Tensions & Hypotheses',
      takeaway: isRewriteDetected
        ? `Refined section per researcher prompt: ${rewriteFocus}`
        : 'Dashed-line tension and hypothesis links isolate unresolved closure discrepancies.',
      body: isRewriteDetected
        ? `Updated analytical synthesis emphasizing ${rewriteFocus}. Contrasts contested empirical tensions with provisional Wall Relay Cabinet R-04 contactor hypotheses.`
        : 'Contrasts formal daytime closure claims (observed record) against contested nocturnal blackout tensions and provisional relay contactor hypotheses.',
      citedNodeIds: validNodes.slice(0, 2),
      citedEdgeIds: validEdges.slice(0, 2),
    },
    {
      heading: '3. Next Field Verification Protocol',
      takeaway: 'Targeted dusk inspection closes remaining single-source evidence gaps.',
      body: 'Schedule dusk voltage and interior contactor inspection to adjudicate remaining provisional dashed-line hypotheses and contested tensions.',
      citedNodeIds: validNodes.slice(0, 1),
      citedEdgeIds: validEdges.slice(0, 1),
    },
  ];

  const rewrittenSectionItem = {
    sectionIndex: targetSecIdx,
    heading: `${targetSecIdx + 1}. Focused Hardware & Root-Cause Analysis (${ctx.primaryKeyword})`,
    takeaway: `Refined section per researcher prompt: ${rewriteFocus}`,
    body: `Updated analytical synthesis emphasizing ${rewriteFocus}. Integrates Wall Relay Cabinet R-04 hardware diagnostics while distinguishing contested empirical tensions from provisional causal hypotheses.`,
    citedNodeIds: citedNodesWithHallucination,
    citedEdgeIds: citedEdgesWithHallucination,
  };

  const evidenceGaps = [
    {
      id: 'gap-synth-1',
      label: 'Capture Interior Contactor Photo',
      detail: 'Confirm lower dusk contactor oxidation inside R-04.',
      actionType: 'open_add_source',
      payload: 'modal',
    },
  ];

  const synthSummary = `Synthesized grounded deliverable with ${sections.length} traced sections.`;

  return {
    title: `Grounded Epistemic Brief · ${ctx.primaryKeyword}`,
    subtitle: `${validNodes.length} grounded entities · ${validEdges.length} grounded links`,
    updatedTitle: null,
    sections,
    rewrittenSections: [rewrittenSectionItem],
    rewrittenSection: rewrittenSectionItem,
    section: rewrittenSectionItem,
    evidenceGaps,
    replyText: synthSummary,
    summary: synthSummary,
  };
}

function buildBlueprintH_IntentRouter(ctx: PromptContext): Record<string, unknown> {
  const directive = ctx.researcherDirective ?? ctx.userPromptTail;
  const tail = directive.toLowerCase();
  let skill = 'curation-scoper';

  if (/\b(model\s*setup|configure\s*model|api\s*key|provider)\b/i.test(tail) || /(配置模型|切换接口)/.test(directive)) {
    skill = 'model-onboarding';
  } else if (
    /\b(brief|framework|deliverable|report|timeline|contradictions|synthesize|rewrite\s+section)\b/i.test(tail) ||
    /(简报|框架|时间线|交付物|第\s*\d+\s*节|改写)/.test(directive)
  ) {
    skill = 'grounded-synthesizer';
  } else if (
    /\b(merge|rename|retype|delete\s+edge|dismiss|promote|mark\s+as\s+observed)\b/i.test(tail) ||
    /(合并|重命名|改归|删掉|改为已确认)/.test(directive)
  ) {
    skill = 'graph-curator';
  } else if (
    /\b(audit|evidence\s+gap|infer\s+tension)\b/i.test(tail) ||
    /(审计|盲区|张力推理)/.test(directive)
  ) {
    skill = 'epistemic-auditor';
  } else if (
    /\b(induce|lens|ontology|entity\s+type|relation\s+type|custom\s+dimension)\b/i.test(tail) ||
    /(透镜|本体|维度|实体类型)/.test(directive)
  ) {
    skill = 'ontology-architect';
  }

  return {
    intent: skill,
    skill,
    skillName: skill,
    targetSkill: skill,
    skillChain: skill === 'ontology-architect' ? ['ontology-architect', 'kg-extractor-resolver', 'epistemic-auditor'] : [skill],
    steps: [`Execute ${skill}`],
    reasoning: `Routed prompt to ${skill}.`,
  };
}

// ============================================================================
// Recursive Strict JSON Schema Projector
// ============================================================================

type JsonSchemaNode = Record<string, unknown>;

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function resolveSchemaRef(
  node: JsonSchemaNode,
  rootSchema: JsonSchemaNode,
): JsonSchemaNode {
  if (!isPlainRecord(node) || !isPlainRecord(rootSchema)) {
    return isPlainRecord(node) ? node : ({ type: 'string' } as JsonSchemaNode);
  }

  let cur: JsonSchemaNode = node;
  const visitedRefs = new Set<string>();

  for (let hop = 0; hop < 16; hop++) {
    const ref = cur.$ref;
    if (typeof ref !== 'string' || !ref.startsWith('#/')) {
      break;
    }
    if (visitedRefs.has(ref)) {
      break;
    }
    visitedRefs.add(ref);

    const parts = ref
      .slice(2)
      .split('/')
      .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));

    let target: unknown = rootSchema;
    let found = true;
    for (const part of parts) {
      if (isPlainRecord(target) && part in target) {
        target = target[part];
      } else {
        found = false;
        break;
      }
    }
    if (!found || !isPlainRecord(target)) {
      break;
    }
    cur = target;
  }

  return cur;
}

function collectUnionVariants(
  rawNode: unknown,
  rootSchema: JsonSchemaNode,
  depth = 0,
): { allowsNull: boolean; variants: JsonSchemaNode[] } {
  if (!isPlainRecord(rawNode)) {
    return { allowsNull: false, variants: [{ type: 'string' }] };
  }
  const resolved = resolveSchemaRef(rawNode, rootSchema);
  if (depth > 16) {
    return { allowsNull: false, variants: [resolved] };
  }

  if (resolved.type === 'null') {
    return { allowsNull: true, variants: [] };
  }

  if (Array.isArray(resolved.type)) {
    const types = (resolved.type as unknown[]).filter((t): t is string => typeof t === 'string');
    const allowsNull = types.includes('null');
    const nonNullTypes = types.filter((t) => t !== 'null');
    if (nonNullTypes.length === 0) {
      return { allowsNull: true, variants: [] };
    }
    const stripped: JsonSchemaNode = {
      ...resolved,
      type: nonNullTypes.length === 1 ? nonNullTypes[0] : nonNullTypes,
    };
    return { allowsNull, variants: [stripped] };
  }

  const unionList = resolved.anyOf ?? resolved.oneOf;
  if (Array.isArray(unionList) && unionList.length > 0) {
    let allowsNull = false;
    const variants: JsonSchemaNode[] = [];
    for (const branch of unionList) {
      if (!isPlainRecord(branch)) continue;
      const sub = collectUnionVariants(branch, rootSchema, depth + 1);
      if (sub.allowsNull) {
        allowsNull = true;
      }
      variants.push(...sub.variants);
    }
    return { allowsNull, variants };
  }

  return { allowsNull: false, variants: [resolved] };
}

function unwrapSchemaNode(
  rawNode: unknown,
  rootSchema: JsonSchemaNode,
): { primary: JsonSchemaNode; allowsNull: boolean; variants: JsonSchemaNode[] } {
  if (!isPlainRecord(rawNode)) {
    const fallback: JsonSchemaNode = { type: 'string' };
    return { primary: fallback, allowsNull: false, variants: [fallback] };
  }

  const { allowsNull, variants } = collectUnionVariants(rawNode, rootSchema, 0);
  if (variants.length === 0) {
    const nullNode: JsonSchemaNode = { type: 'null' };
    return { primary: nullNode, allowsNull: true, variants: [] };
  }
  return {
    primary: variants[0],
    allowsNull,
    variants,
  };
}

function normalizePropKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '');
}

const PROPERTY_ALIASES: Record<string, string[]> = {
  epistemicboundary: ['boundary', 'epistemicboundary'],
  boundary: ['boundary', 'epistemicboundary'],
  sourceanchors: ['anchors', 'sourceanchors'],
  parsedanchors: ['anchors', 'sourceanchors'],
  blocks: ['anchors'],
  dataslices: ['slices', 'dataslices'],
  proposedslices: ['slices'],
  extractedslices: ['slices'],
  projectthemes: ['themes', 'projectthemes'],
  proposedthemes: ['themes', 'proposedthemes'],
  newthemes: ['themes', 'newthemes'],
  discoveredthemes: ['themes'],
  themeids: ['themeslugs', 'themes'],
  themeslugs: ['themeslugs', 'themes'],
  cues: ['signals'],
  sharedentitytypes: ['sharedentitytypes', 'entitytypes'],
  sharedrelationtypes: ['sharedrelationtypes', 'relationtypes'],
  candidatelenses: ['lenses', 'candidatelenses'],
  proposedlenses: ['lenses', 'proposedlenses'],
  entitymentions: ['mentions', 'entities'],
  canonicalnodes: ['canonicalnodes', 'entities', 'nodes'],
  observedtriples: ['observedtriples', 'triples', 'relations'],
  relationtriples: ['triples', 'relations'],
  inferredtriples: ['inferredtriples', 'triples', 'relations'],
  evidencegaps: ['evidencegaps', 'gaps'],
  rewrittensections: ['rewrittensections'],
  replytext: ['replytext', 'summary'],
  focusedsliceids: ['focusedsliceids', 'matchedsliceids', 'sliceids'],
  matchedsliceids: ['matchedsliceids', 'focusedsliceids', 'sliceids'],
  targetsliceids: ['matchedsliceids', 'sliceids'],
  rawquote: ['rawquote', 'rawtext', 'summary'],
  rawtext: ['rawtext', 'rawquote', 'summary'],
  evidencenote: ['evidencenote', 'summary', 'rationale'],
  judgmentreason: ['judgmentreason', 'reason', 'rationale'],
  fromtypeid: ['fromtypeid', 'domain'],
  totypeid: ['totypeid', 'range'],
};

function lookupBlueprintField(
  source: unknown,
  propKey: string,
): { found: boolean; value: unknown } {
  if (!isPlainRecord(source)) {
    return { found: false, value: undefined };
  }
  const rec = source;
  if (propKey in rec) {
    return { found: true, value: rec[propKey] };
  }

  const normTarget = normalizePropKey(propKey);
  const candidates = [normTarget, ...(PROPERTY_ALIASES[normTarget] ?? [])];

  const entries = Object.entries(rec);
  for (const cand of candidates) {
    for (const [k, v] of entries) {
      if (normalizePropKey(k) === cand) {
        return { found: true, value: v };
      }
    }
  }
  return { found: false, value: undefined };
}

function pickBestEnumOption(enumValues: unknown[], preferred: unknown): unknown {
  if (enumValues.length === 0) return preferred;
  if (preferred !== undefined && enumValues.includes(preferred)) {
    return preferred;
  }
  if (typeof preferred === 'string') {
    const prefNorm = normalizePropKey(preferred);
    for (const opt of enumValues) {
      if (typeof opt === 'string') {
        const optNorm = normalizePropKey(opt);
        if (optNorm === prefNorm || optNorm.includes(prefNorm) || prefNorm.includes(optNorm)) {
          return opt;
        }
      }
    }
  }
  return enumValues[0];
}

function inferOntologyEntityIdStyle(rootSchema: JsonSchemaNode): 'id' | 'slug' | 'name' {
  if (!isPlainRecord(rootSchema.properties)) return 'id';
  const props = rootSchema.properties as Record<string, JsonSchemaNode>;
  const entityArr =
    props.sharedEntityTypes ?? props.entityTypes ?? props.entity_types ?? props.entities;
  if (isPlainRecord(entityArr) && isPlainRecord(entityArr.items)) {
    const itemNode = resolveSchemaRef(entityArr.items, rootSchema);
    const itemProps = isPlainRecord(itemNode.properties)
      ? Object.keys(itemNode.properties)
      : [];
    if (itemProps.includes('id') || itemProps.includes('key')) return 'id';
    if (itemProps.includes('slug')) return 'slug';
    if (itemProps.includes('name')) return 'name';
  }
  const lensesArr = props.lenses ?? props.candidateLenses ?? props.proposedLenses;
  if (isPlainRecord(lensesArr) && isPlainRecord(lensesArr.items)) {
    const lensNode = resolveSchemaRef(lensesArr.items, rootSchema);
    const lProps = isPlainRecord(lensNode.properties)
      ? (lensNode.properties as Record<string, JsonSchemaNode>)
      : {};
    const nestedEnt = lProps.entityTypes ?? lProps.entities;
    if (isPlainRecord(nestedEnt) && isPlainRecord(nestedEnt.items)) {
      const itemNode = resolveSchemaRef(nestedEnt.items, rootSchema);
      const itemProps = isPlainRecord(itemNode.properties)
        ? Object.keys(itemNode.properties)
        : [];
      if (itemProps.includes('id') || itemProps.includes('key')) return 'id';
      if (itemProps.includes('slug')) return 'slug';
      if (itemProps.includes('name')) return 'name';
    }
  }
  return 'id';
}

function synthesizeLeafFallback(
  primary: JsonSchemaNode,
  propKey: string,
  ctx: PromptContext,
): unknown {
  if (!isPlainRecord(primary)) {
    return `Grounded analysis for ${ctx.primaryKeyword}`;
  }
  if ('const' in primary) {
    return primary.const;
  }
  if (Array.isArray(primary.enum) && primary.enum.length > 0) {
    return primary.enum[0];
  }

  const keyLower = normalizePropKey(propKey);
  const schemaType = primary.type;

  if (schemaType === 'boolean') {
    if (/clarif|disable|empty|conflict|error|fail|symmetric|reset/i.test(propKey)) {
      return false;
    }
    return true;
  }

  if (schemaType === 'number' || schemaType === 'integer') {
    const min = typeof primary.minimum === 'number' ? primary.minimum : undefined;
    const max = typeof primary.maximum === 'number' ? primary.maximum : undefined;
    let val = 1;
    if (keyLower.includes('confidence') || keyLower.includes('score') || keyLower.includes('threshold')) {
      val = schemaType === 'integer' ? 90 : 0.91;
    } else if (keyLower === 'x' || keyLower === 'y') {
      val = 20;
    } else if (keyLower === 'w' || keyLower === 'h' || keyLower.includes('width') || keyLower.includes('height')) {
      val = 30;
    } else if (keyLower.includes('pageno') || keyLower.includes('page')) {
      val = 1;
    } else if (keyLower.includes('startsec')) {
      val = 1;
    } else if (keyLower.includes('endsec') || keyLower.includes('duration')) {
      val = 8;
    } else if (keyLower.includes('index') || keyLower.includes('order')) {
      val = 0;
    }
    if (min !== undefined && val < min) val = min;
    if (max !== undefined && val > max) val = max;
    return schemaType === 'integer' ? Math.round(val) : val;
  }

  // Default string synthesis grounded in prompt context
  if (keyLower.includes('sliceid')) return ctx.sliceIds[0] ?? 'SLC-01';
  if (keyLower.includes('sourceid')) return ctx.sourceIds[0] ?? 'SRC-01';
  if (keyLower.includes('entitytypeid')) return ctx.entityTypeIds[0] ?? 'ET-ASSET';
  if (keyLower.includes('relationtypeid')) return ctx.relationTypeIds[0] ?? 'RT-LOCATED';
  if (keyLower.includes('fromnodeid')) return ctx.nodeIds[0] ?? 'node-lamp-07';
  if (keyLower.includes('tonodeid')) return ctx.nodeIds[1] ?? ctx.nodeIds[0] ?? 'node-east-alley';
  if (keyLower.includes('nodeid')) return ctx.nodeIds[0] ?? 'node-lamp-07';
  if (keyLower.includes('edgeid') || keyLower.includes('tripleid')) return ctx.edgeIds[0] ?? 'REL-01';
  if (keyLower === 'color') return 'amber';
  if (keyLower.includes('modality')) return ctx.modality;
  if (keyLower.includes('boundary')) {
    return 'Establishes local field state; requires cross-source corroboration for feeder-wide claims.';
  }
  if (keyLower.includes('takeaway')) {
    return `Key finding grounded in ${ctx.primaryKeyword} field evidence.`;
  }
  if (keyLower.includes('tagline')) {
    return `Frames ${ctx.primaryKeyword} evidence across complementary analytical dimensions`;
  }

  let str = `Grounded analysis for ${ctx.primaryKeyword}`;
  const minLen = typeof primary.minLength === 'number' ? primary.minLength : 0;
  const maxLen = typeof primary.maxLength === 'number' ? primary.maxLength : undefined;
  while (str.length < minLen) {
    str += ` · ${ctx.primaryKeyword}`;
  }
  if (maxLen !== undefined && str.length > maxLen) {
    str = str.slice(0, maxLen);
  }
  return str;
}

function projectOntoJsonSchema(
  rawSchemaNode: unknown,
  rootSchema: JsonSchemaNode,
  blueprintData: unknown,
  ctx: PromptContext,
  propKey = 'root',
  depth = 0,
): unknown {
  if (depth > 16) {
    return null;
  }
  if (!isPlainRecord(rawSchemaNode)) {
    return typeof blueprintData === 'string'
      ? blueprintData
      : `Grounded analysis for ${ctx.primaryKeyword}`;
  }

  const { primary, allowsNull, variants } = unwrapSchemaNode(rawSchemaNode, rootSchema);

  if (blueprintData === null && allowsNull) {
    return null;
  }

  // Nullable property default policy: if an optional nullable field was not explicitly populated by the blueprint, return null cleanly!
  if (blueprintData === undefined && allowsNull) {
    return null;
  }

  if (primary.type === 'null') {
    return null;
  }

  if (isPlainRecord(primary) && 'const' in primary) {
    return primary.const;
  }

  if (isPlainRecord(primary) && Array.isArray(primary.enum) && primary.enum.length > 0) {
    return pickBestEnumOption(primary.enum, blueprintData);
  }

  // Handle multi-variant discriminated unions by matching variant const/enum against blueprintData
  if (variants.length > 1) {
    if (isPlainRecord(blueprintData)) {
      const bpObj = blueprintData;
      for (const variant of variants) {
        const vProps = isPlainRecord(variant.properties)
          ? (variant.properties as Record<string, JsonSchemaNode>)
          : {};
        const matchesDiscriminator = Object.entries(vProps).some(([k, rawSub]) => {
          if (k in bpObj && isPlainRecord(rawSub)) {
            const sub = resolveSchemaRef(rawSub, rootSchema);
            if ('const' in sub && sub.const === bpObj[k]) return true;
            if (Array.isArray(sub.enum) && sub.enum.includes(bpObj[k])) return true;
          }
          return false;
        });
        if (matchesDiscriminator) {
          return projectOntoJsonSchema(variant, rootSchema, blueprintData, ctx, propKey, depth + 1);
        }
      }
    }
    return projectOntoJsonSchema(variants[0], rootSchema, blueprintData ?? {}, ctx, propKey, depth + 1);
  }

  // Object projection: strictly populate ONLY schema-declared properties (satisfies additionalProperties: false)
  if (primary.type === 'object' || isPlainRecord(primary.properties)) {
    const props = isPlainRecord(primary.properties)
      ? (primary.properties as Record<string, JsonSchemaNode>)
      : {};
    const propNames = Object.keys(props);

    if (propNames.length === 0) {
      // Open dictionary / record object (e.g. structuredPayload)
      if (isPlainRecord(blueprintData)) {
        return blueprintData;
      }
      return {};
    }

    const out: Record<string, unknown> = {};
    for (const key of propNames) {
      const childSchema = props[key];
      const looked = lookupBlueprintField(blueprintData, key);
      out[key] = projectOntoJsonSchema(
        childSchema,
        rootSchema,
        looked.found ? looked.value : undefined,
        ctx,
        key,
        depth + 1,
      );
    }
    return out;
  }

  // Tuple / Array projection
  if (primary.type === 'array' || primary.items !== undefined || primary.prefixItems !== undefined) {
    const prefixItems = Array.isArray(primary.prefixItems)
      ? (primary.prefixItems as JsonSchemaNode[])
      : null;

    // Fixed-length tuple such as [startSec, endSec]
    if (prefixItems && prefixItems.length > 0) {
      const srcArr = Array.isArray(blueprintData) ? blueprintData : [1, 7];
      return prefixItems.map((itemSchema, idx) =>
        projectOntoJsonSchema(
          itemSchema,
          rootSchema,
          srcArr[idx],
          ctx,
          `${propKey}_${idx}`,
          depth + 1,
        ),
      );
    }

    const itemSchema = isPlainRecord(primary.items)
      ? primary.items
      : ({ type: 'string' } as JsonSchemaNode);

    const minItems = typeof primary.minItems === 'number' ? primary.minItems : 0;
    const maxItems = typeof primary.maxItems === 'number' ? primary.maxItems : undefined;

    const resolvedItemSchema = resolveSchemaRef(itemSchema, rootSchema);

    // Special check for fixed-2 numeric range arrays encoded via minItems=2, maxItems=2
    if (
      minItems === 2 &&
      maxItems === 2 &&
      (resolvedItemSchema.type === 'number' || resolvedItemSchema.type === 'integer')
    ) {
      if (Array.isArray(blueprintData) && blueprintData.length === 2) {
        return blueprintData;
      }
      return [1, 7];
    }

    let rawList: unknown[];
    if (Array.isArray(blueprintData)) {
      rawList = blueprintData;
    } else if (blueprintData !== undefined && blueprintData !== null) {
      rawList = [blueprintData];
    } else {
      const keyNorm = normalizePropKey(propKey);
      if (keyNorm.includes('signal') || keyNorm.includes('cue')) {
        rawList = [ctx.primaryKeyword, 'Relay Cabinet R-04'];
      } else if (keyNorm.includes('alias')) {
        rawList = ['Relay Cabinet R-04', 'R-04'];
      } else if (keyNorm.includes('sliceid')) {
        rawList = ctx.sliceIds.slice(0, 2);
      } else if (keyNorm.includes('excludesourceid')) {
        rawList = [];
      } else if (keyNorm.includes('sourceid')) {
        rawList = ctx.sourceIds.slice(0, 2);
      } else if (keyNorm.includes('nodeid')) {
        rawList = ctx.explicitZeroGraph ? [] : ctx.nodeIds.slice(0, 2);
      } else if (keyNorm.includes('edgeid')) {
        rawList = ctx.explicitZeroGraph ? [] : ctx.edgeIds.slice(0, 2);
      } else if (keyNorm.includes('theme')) {
        rawList = ctx.themeSlugs.slice(0, 2);
      } else {
        rawList = minItems > 0 ? new Array(minItems).fill({}) : [{}];
      }
    }

    while (rawList.length < minItems) {
      rawList = [...rawList, rawList[rawList.length - 1] ?? {}];
    }
    if (maxItems !== undefined && rawList.length > maxItems) {
      rawList = rawList.slice(0, maxItems);
    }

    return rawList.map((entry, idx) =>
      projectOntoJsonSchema(
        itemSchema,
        rootSchema,
        entry,
        ctx,
        `${propKey}_item_${idx}`,
        depth + 1,
      ),
    );
  }

  // Primitive scalar coercion / fallback
  if (primary.type === 'string') {
    if (typeof blueprintData === 'string') {
      const maxLen = typeof primary.maxLength === 'number' ? primary.maxLength : undefined;
      return maxLen !== undefined && blueprintData.length > maxLen
        ? blueprintData.slice(0, maxLen)
        : blueprintData;
    }
    return synthesizeLeafFallback(primary, propKey, ctx);
  }

  if (primary.type === 'number' || primary.type === 'integer') {
    if (typeof blueprintData === 'number' && Number.isFinite(blueprintData)) {
      let v = primary.type === 'integer' ? Math.round(blueprintData) : blueprintData;
      if (typeof primary.minimum === 'number' && v < primary.minimum) v = primary.minimum;
      if (typeof primary.maximum === 'number' && v > primary.maximum) v = primary.maximum;
      return v;
    }
    return synthesizeLeafFallback(primary, propKey, ctx);
  }

  if (primary.type === 'boolean') {
    if (typeof blueprintData === 'boolean') return blueprintData;
    return synthesizeLeafFallback(primary, propKey, ctx);
  }

  if (blueprintData !== undefined) {
    return blueprintData;
  }
  return synthesizeLeafFallback(primary, propKey, ctx);
}

function synthesizeStructuredPayload(params: {
  schemaName: string | null;
  schema: JsonSchemaNode | null;
  fullPromptText: string;
  userPromptTail: string;
  attachments: Array<{ mimeType?: string; filename?: string }>;
  mode: MockLlmMode;
}): unknown {
  const ctx = extractPromptContext(
    params.fullPromptText,
    params.userPromptTail,
    params.attachments,
    params.mode,
  );

  const rootSchema = isPlainRecord(params.schema) ? params.schema : null;
  const unwrappedRoot = rootSchema ? unwrapSchemaNode(rootSchema, rootSchema).primary : null;
  const rootProps =
    unwrappedRoot && isPlainRecord(unwrappedRoot.properties)
      ? Object.keys(unwrappedRoot.properties)
      : [];

  const blueprintKind = detectSkillBlueprint(params.schemaName, rootProps, ctx);
  let blueprintData: Record<string, unknown>;

  switch (blueprintKind) {
    case 'modality_or_slicer':
      blueprintData = buildBlueprintA_ModalityAndSlicer(ctx);
      break;
    case 'curation_scoper':
      blueprintData = buildBlueprintB_CurationScoper(ctx);
      break;
    case 'ontology_architect': {
      const idStyle = unwrappedRoot ? inferOntologyEntityIdStyle(unwrappedRoot) : 'id';
      blueprintData = buildBlueprintC_OntologyArchitect(ctx, idStyle, rootProps);
      break;
    }
    case 'kg_extractor':
      blueprintData = buildBlueprintD_KgExtractor(ctx);
      break;
    case 'epistemic_auditor':
      blueprintData = buildBlueprintE_EpistemicAuditor(ctx);
      break;
    case 'graph_curator':
      blueprintData = buildBlueprintF_GraphCurator(ctx);
      break;
    case 'grounded_synthesizer':
      blueprintData = buildBlueprintG_GroundedSynthesizer(ctx);
      break;
    case 'intent_router':
      blueprintData = buildBlueprintH_IntentRouter(ctx);
      break;
  }

  if (!rootSchema) {
    return blueprintData;
  }
  return projectOntoJsonSchema(rootSchema, rootSchema, blueprintData, ctx, 'root', 0);
}

// ============================================================================
// Message & Schema Extraction Utilities for OpenAI Tier 1/2/3 & Gemini REST
// ============================================================================

const SCHEMA_PROP_KEYWORDS = [
  'type',
  'anyOf',
  'oneOf',
  '$ref',
  'enum',
  'const',
  'properties',
  'items',
  'prefixItems',
] as const;

function isPlausibleJsonSchemaObject(val: unknown): val is JsonSchemaNode {
  if (!isPlainRecord(val)) return false;

  // Reject GeoJSON Feature / FeatureCollection or arbitrary data records whose `properties` values are primitives!
  if ('properties' in val) {
    if (!isPlainRecord(val.properties)) return false;
    const propEntries = Object.values(val.properties);
    if (propEntries.length === 0 && val.additionalProperties === undefined) {
      return false;
    }
    for (const child of propEntries) {
      if (!isPlainRecord(child)) return false;
      const hasKeyword = SCHEMA_PROP_KEYWORDS.some((kw) => kw in child);
      if (!hasKeyword) return false;
    }
    return true;
  }

  if (Array.isArray(val.anyOf) && val.anyOf.length > 0 && val.anyOf.every(isPlainRecord)) {
    return true;
  }
  if (Array.isArray(val.oneOf) && val.oneOf.length > 0 && val.oneOf.every(isPlainRecord)) {
    return true;
  }
  if (val.type === 'array' && isPlainRecord(val.items)) {
    return true;
  }
  return false;
}

function extractBalancedJsonObjects(text: string): JsonSchemaNode[] {
  const found: JsonSchemaNode[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inString) {
        if (escape) {
          escape = false;
        } else if (ch === '\\') {
          escape = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const candidate = text.slice(i, j + 1);
          if (
            candidate.includes('"properties"') ||
            candidate.includes('"anyOf"') ||
            candidate.includes('"oneOf"')
          ) {
            try {
              const parsed = JSON.parse(candidate) as unknown;
              if (isPlausibleJsonSchemaObject(parsed)) {
                found.push(parsed);
              }
            } catch {
              // Ignore non-JSON braces
            }
          }
          i = j;
          break;
        }
      }
    }
  }
  return found;
}

function parseOpenAiMessages(messages: unknown): {
  fullText: string;
  userTail: string;
  attachments: Array<{ mimeType?: string; filename?: string }>;
  embeddedSchema: JsonSchemaNode | null;
} {
  if (!Array.isArray(messages)) {
    return { fullText: '', userTail: '', attachments: [], embeddedSchema: null };
  }
  const textChunks: string[] = [];
  const systemChunks: string[] = [];
  let lastUserText = '';
  const attachments: Array<{ mimeType?: string; filename?: string }> = [];

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = String((msg as Record<string, unknown>).role ?? '');
    const content = (msg as Record<string, unknown>).content;
    if (typeof content === 'string') {
      textChunks.push(content);
      if (role === 'system' || role === 'developer') systemChunks.push(content);
      if (role === 'user') lastUserText = content;
    } else if (Array.isArray(content)) {
      const subTexts: string[] = [];
      for (const part of content) {
        if (!part || typeof part !== 'object') continue;
        const p = part as Record<string, unknown>;
        if (typeof p.text === 'string') {
          subTexts.push(p.text);
        } else if (p.type === 'image_url' && p.image_url && typeof p.image_url === 'object') {
          const url = String((p.image_url as Record<string, unknown>).url ?? '');
          const m = /^data:([^;,]+)/i.exec(url);
          attachments.push({ mimeType: m ? m[1] : 'image/png' });
        } else if (p.type === 'input_audio' && p.input_audio && typeof p.input_audio === 'object') {
          const fmt = String((p.input_audio as Record<string, unknown>).format ?? 'wav');
          attachments.push({ mimeType: `audio/${fmt}` });
        } else if (p.type === 'file' && p.file && typeof p.file === 'object') {
          const fileObj = p.file as Record<string, unknown>;
          const fname = typeof fileObj.filename === 'string' ? fileObj.filename : undefined;
          const fileData = typeof fileObj.file_data === 'string' ? fileObj.file_data : '';
          const m = /^data:([^;,]+)/i.exec(fileData);
          attachments.push({ mimeType: m ? m[1] : undefined, filename: fname });
        }
      }
      const joined = subTexts.join('\n');
      textChunks.push(joined);
      if (role === 'system' || role === 'developer') systemChunks.push(joined);
      if (role === 'user') lastUserText = joined;
    }
  }

  const fullText = textChunks.join('\n\n');
  const systemSchemas = extractBalancedJsonObjects(systemChunks.join('\n\n'));
  const candidateSchemas =
    systemSchemas.length > 0 ? systemSchemas : extractBalancedJsonObjects(fullText);
  const embeddedSchema =
    candidateSchemas.length > 0 ? candidateSchemas[candidateSchemas.length - 1] : null;

  return {
    fullText,
    userTail: lastUserText || fullText.slice(-1200),
    attachments,
    embeddedSchema,
  };
}

function parseGeminiContents(body: Record<string, unknown>): {
  fullText: string;
  userTail: string;
  attachments: Array<{ mimeType?: string; filename?: string }>;
} {
  const chunks: string[] = [];
  let userTail = '';
  const attachments: Array<{ mimeType?: string; filename?: string }> = [];

  const pushParts = (parts: unknown, isUser: boolean): void => {
    if (!Array.isArray(parts)) return;
    const localTexts: string[] = [];
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      const p = part as Record<string, unknown>;
      if (typeof p.text === 'string') {
        localTexts.push(p.text);
      }
      if (p.inlineData && typeof p.inlineData === 'object') {
        const inline = p.inlineData as Record<string, unknown>;
        if (typeof inline.mimeType === 'string') {
          attachments.push({ mimeType: inline.mimeType });
        }
      }
      if (p.fileData && typeof p.fileData === 'object') {
        const fd = p.fileData as Record<string, unknown>;
        if (typeof fd.mimeType === 'string') {
          attachments.push({ mimeType: fd.mimeType });
        }
      }
    }
    const joined = localTexts.join('\n');
    if (joined) {
      chunks.push(joined);
      if (isUser) userTail = joined;
    }
  };

  if (body.systemInstruction && typeof body.systemInstruction === 'object') {
    const sys = body.systemInstruction as Record<string, unknown>;
    if (typeof sys.text === 'string') chunks.push(sys.text);
    pushParts(sys.parts, false);
  } else if (typeof body.systemInstruction === 'string') {
    chunks.push(body.systemInstruction);
  }

  if (Array.isArray(body.contents)) {
    for (const c of body.contents) {
      if (!c || typeof c !== 'object') continue;
      const rec = c as Record<string, unknown>;
      pushParts(rec.parts, rec.role !== 'model');
    }
  }

  const fullText = chunks.join('\n\n');
  return {
    fullText,
    userTail: userTail || fullText.slice(-1200),
    attachments,
  };
}

// ============================================================================
// HTTP Server Lifecycle
// ============================================================================

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload)),
  });
  res.end(payload);
}

function isUnauthorizedHeader(req: http.IncomingMessage, urlObj: URL): boolean {
  const auth = String(req.headers.authorization ?? '');
  const apiKeyHeader = String(req.headers['x-goog-api-key'] ?? urlObj.searchParams.get('key') ?? '');
  const combined = `${auth} ${apiKeyHeader}`.toLowerCase();
  return combined.includes('invalid-key') || combined.includes('unauthorized') || combined.includes('bad-key');
}

export async function startMockLlmServer(
  initialMode: Partial<MockLlmMode> = {},
): Promise<MockLlmServerHandle> {
  let mode: MockLlmMode = { ...DEFAULT_MODE, ...initialMode };
  const requests: MockLlmRecordedRequest[] = [];
  let reqSeq = 0;

  const consumeSimulatedError = (): number | null => {
    if (mode.simulateErrorStatus === null) return null;
    const status = mode.simulateErrorStatus;
    if (typeof mode.simulateErrorCount === 'number') {
      if (mode.simulateErrorCount <= 0) {
        mode.simulateErrorStatus = null;
        mode.simulateErrorCount = null;
        return null;
      }
      mode.simulateErrorCount -= 1;
      if (mode.simulateErrorCount <= 0) {
        mode.simulateErrorStatus = null;
        mode.simulateErrorCount = null;
      }
    }
    return status;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
      const rawPath = urlObj.pathname;
      const normalizedPath = rawPath.replace(/^(?:\/v1)+/, '');

      if (mode.latencyMs > 0) {
        await new Promise((r) => setTimeout(r, mode.latencyMs));
      }

      // --- Internal Mock Control & Codex Bridge Endpoints ---
      if (rawPath === '/__mock/requests' && method === 'GET') {
        sendJson(res, 200, { requests, mode });
        return;
      }
      if (rawPath === '/__mock/config' && method === 'POST') {
        const patch = await readJsonBody(req);
        mode = { ...mode, ...(patch as Partial<MockLlmMode>) };
        sendJson(res, 200, { ok: true, mode });
        return;
      }
      if (rawPath === '/__mock/reset' && method === 'POST') {
        mode = { ...DEFAULT_MODE };
        requests.length = 0;
        sendJson(res, 200, { ok: true, mode });
        return;
      }
      if (rawPath === '/__mock/synthesize' && method === 'POST') {
        const body = await readJsonBody(req);
        const simErr = consumeSimulatedError();
        const promptText = String(body.promptText ?? '');
        const schemaName = typeof body.schemaName === 'string' ? body.schemaName : 'codex_exec';
        let schema =
          body.schema && typeof body.schema === 'object' && !Array.isArray(body.schema)
            ? (body.schema as JsonSchemaNode)
            : null;
        if (!schema) {
          const embedded = extractBalancedJsonObjects(promptText);
          if (embedded.length > 0) schema = embedded[embedded.length - 1];
        }

        if (simErr !== null) {
          requests.push({
            id: `mock-req-${++reqSeq}`,
            timestamp: new Date().toISOString(),
            method,
            path: rawPath,
            kind: 'codex_synthesize',
            source: 'codex_cli',
            model: typeof body.model === 'string' ? body.model : 'codex-mock',
            schemaName,
            responseFormatType: 'json_schema',
            stream: false,
            dimensionsParam: null,
            promptSnippet: promptText.slice(-240),
            statusCode: simErr,
          });
          sendJson(res, simErr, { error: { message: `Simulated error ${simErr}`, type: 'mock_error' } });
          return;
        }

        const data = synthesizeStructuredPayload({
          schemaName,
          schema,
          fullPromptText: promptText,
          userPromptTail: promptText.slice(-1200),
          attachments: [],
          mode,
        });
        const jsonText = JSON.stringify(data);
        requests.push({
          id: `mock-req-${++reqSeq}`,
          timestamp: new Date().toISOString(),
          method,
          path: rawPath,
          kind: 'codex_synthesize',
          source: 'codex_cli',
          model: typeof body.model === 'string' ? body.model : 'codex-mock',
          schemaName,
          responseFormatType: 'json_schema',
          stream: false,
          dimensionsParam: null,
          promptSnippet: promptText.slice(-240),
          statusCode: 200,
        });
        sendJson(res, 200, { data, jsonText });
        return;
      }

      // --- Auth & Simulated Fault Check ---
      if (isUnauthorizedHeader(req, urlObj)) {
        sendJson(res, 401, {
          error: {
            message: 'Invalid authentication credentials provided to mock LLM.',
            type: 'invalid_request_error',
            code: 'invalid_api_key',
          },
        });
        return;
      }

      // --- 1. OpenAI GET /v1/models ---
      if (normalizedPath === '/models' && method === 'GET') {
        const simErr = consumeSimulatedError();
        const status = simErr ?? 200;
        requests.push({
          id: `mock-req-${++reqSeq}`,
          timestamp: new Date().toISOString(),
          method,
          path: rawPath,
          kind: 'models',
          source: 'http',
          model: null,
          schemaName: null,
          responseFormatType: null,
          stream: false,
          dimensionsParam: null,
          promptSnippet: '',
          statusCode: status,
        });
        if (simErr !== null) {
          sendJson(res, simErr, { error: { message: `Simulated error ${simErr}`, type: 'mock_error' } });
          return;
        }
        sendJson(res, 200, {
          object: 'list',
          data: [
            { id: 'mock-multimodal-v1', object: 'model', created: 1760000000, owned_by: 'fieldnotes-mock' },
            { id: 'mock-fast-v1', object: 'model', created: 1760000000, owned_by: 'fieldnotes-mock' },
            { id: 'mock-deep-v1', object: 'model', created: 1760000000, owned_by: 'fieldnotes-mock' },
            { id: 'mock-embed-768', object: 'model', created: 1760000000, owned_by: 'fieldnotes-mock' },
          ],
        });
        return;
      }

      // --- 2. OpenAI POST /v1/chat/completions ---
      if (normalizedPath === '/chat/completions' && method === 'POST') {
        const body = await readJsonBody(req);
        const model = typeof body.model === 'string' ? body.model : 'mock-fast-v1';
        const isStream = body.stream === true;
        const responseFormat =
          body.response_format && typeof body.response_format === 'object'
            ? (body.response_format as Record<string, unknown>)
            : null;
        const rfType = typeof responseFormat?.type === 'string' ? responseFormat.type : null;

        const { fullText, userTail, attachments, embeddedSchema } = parseOpenAiMessages(
          body.messages,
        );

        const simErr = consumeSimulatedError();
        if (simErr !== null) {
          requests.push({
            id: `mock-req-${++reqSeq}`,
            timestamp: new Date().toISOString(),
            method,
            path: rawPath,
            kind: 'chat_completions',
            source: 'http',
            model,
            schemaName: null,
            responseFormatType: rfType,
            stream: isStream,
            dimensionsParam: null,
            promptSnippet: userTail.slice(-240),
            statusCode: simErr,
          });
          sendJson(res, simErr, {
            error: { message: `Simulated upstream LLM status ${simErr}`, type: 'mock_error' },
          });
          return;
        }

        // 3-Tier Structured Output Fallback Simulation
        if (mode.structuredTier === 'force_tier2' && rfType === 'json_schema') {
          requests.push({
            id: `mock-req-${++reqSeq}`,
            timestamp: new Date().toISOString(),
            method,
            path: rawPath,
            kind: 'chat_completions',
            source: 'http',
            model,
            schemaName: null,
            responseFormatType: rfType,
            stream: isStream,
            dimensionsParam: null,
            promptSnippet: userTail.slice(-240),
            statusCode: 400,
          });
          sendJson(res, 400, {
            error: {
              message: 'response_format of type json_schema is not supported by this model.',
              type: 'invalid_request_error',
            },
          });
          return;
        }

        if (mode.structuredTier === 'force_tier3' && responseFormat !== null) {
          requests.push({
            id: `mock-req-${++reqSeq}`,
            timestamp: new Date().toISOString(),
            method,
            path: rawPath,
            kind: 'chat_completions',
            source: 'http',
            model,
            schemaName: null,
            responseFormatType: rfType,
            stream: isStream,
            dimensionsParam: null,
            promptSnippet: userTail.slice(-240),
            statusCode: 400,
          });
          sendJson(res, 400, {
            error: {
              message: 'response_format parameter is not supported by this model.',
              type: 'invalid_request_error',
            },
          });
          return;
        }

        let schemaName: string | null = null;
        let schema: JsonSchemaNode | null = null;

        if (rfType === 'json_schema' && responseFormat?.json_schema && typeof responseFormat.json_schema === 'object') {
          const js = responseFormat.json_schema as Record<string, unknown>;
          schemaName = typeof js.name === 'string' ? js.name : null;
          if (js.schema && typeof js.schema === 'object') {
            schema = js.schema as JsonSchemaNode;
          }
        } else if (embeddedSchema) {
          schema = embeddedSchema;
        }

        let assistantContent: string;
        const isPing =
          !schema &&
          ((typeof body.max_tokens === 'number' && body.max_tokens <= 32) ||
            /^\s*(ping|hello|test|hi|ok)\b/i.test(userTail));

        if (isPing) {
          assistantContent = rfType === 'json_object' ? '{"ok":true}' : 'OK';
        } else if (schema || rfType === 'json_object' || mode.structuredTier === 'force_tier3') {
          const synthesized = synthesizeStructuredPayload({
            schemaName,
            schema,
            fullPromptText: fullText,
            userPromptTail: userTail,
            attachments,
            mode,
          });
          const rawJson = JSON.stringify(synthesized);
          assistantContent =
            mode.structuredTier === 'force_tier3' && responseFormat === null
              ? `Here is the requested JSON output:\n\`\`\`json\n${rawJson}\n\`\`\``
              : rawJson;
        } else {
          assistantContent = `Mock assistant response for: ${userTail.slice(0, 120)}`;
        }

        requests.push({
          id: `mock-req-${++reqSeq}`,
          timestamp: new Date().toISOString(),
          method,
          path: rawPath,
          kind: 'chat_completions',
          source: 'http',
          model,
          schemaName,
          responseFormatType: rfType,
          stream: isStream,
          dimensionsParam: null,
          promptSnippet: userTail.slice(-240),
          statusCode: 200,
        });

        if (isStream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          const midpoint = Math.max(1, Math.floor(assistantContent.length / 2));
          const parts = [assistantContent.slice(0, midpoint), assistantContent.slice(midpoint)];
          for (let i = 0; i < parts.length; i++) {
            if (!parts[i]) continue;
            const chunkPayload = {
              id: `chatcmpl-mock-${reqSeq}`,
              object: 'chat.completion.chunk',
              created: 1764520000,
              model,
              choices: [
                {
                  index: 0,
                  delta: i === 0 ? { role: 'assistant', content: parts[i] } : { content: parts[i] },
                  finish_reason: null,
                },
              ],
            };
            res.write(`data: ${JSON.stringify(chunkPayload)}\n\n`);
          }
          const finalChunk = {
            id: `chatcmpl-mock-${reqSeq}`,
            object: 'chat.completion.chunk',
            created: 1764520000,
            model,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          };
          res.write(`data: ${JSON.stringify(finalChunk)}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        sendJson(res, 200, {
          id: `chatcmpl-mock-${reqSeq}`,
          object: 'chat.completion',
          created: 1764520000,
          model,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: assistantContent,
              },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 180,
            total_tokens: 300,
          },
        });
        return;
      }

      // --- 3. OpenAI POST /v1/embeddings ---
      if (normalizedPath === '/embeddings' && method === 'POST') {
        const body = await readJsonBody(req);
        const model = typeof body.model === 'string' ? body.model : 'mock-embed-768';
        const reqDims = typeof body.dimensions === 'number' ? body.dimensions : null;

        const simErr = consumeSimulatedError();
        if (simErr !== null) {
          requests.push({
            id: `mock-req-${++reqSeq}`,
            timestamp: new Date().toISOString(),
            method,
            path: rawPath,
            kind: 'embeddings',
            source: 'http',
            model,
            schemaName: null,
            responseFormatType: null,
            stream: false,
            dimensionsParam: reqDims,
            promptSnippet: '',
            statusCode: simErr,
          });
          sendJson(res, simErr, {
            error: { message: `Simulated embedding error ${simErr}`, type: 'mock_error' },
          });
          return;
        }

        if (mode.rejectDimensionsParam && body.dimensions !== undefined) {
          requests.push({
            id: `mock-req-${++reqSeq}`,
            timestamp: new Date().toISOString(),
            method,
            path: rawPath,
            kind: 'embeddings',
            source: 'http',
            model,
            schemaName: null,
            responseFormatType: null,
            stream: false,
            dimensionsParam: reqDims,
            promptSnippet: 'rejected-dimensions-param',
            statusCode: 400,
          });
          sendJson(res, 400, {
            error: {
              message: 'This model does not support specifying dimensions.',
              type: 'invalid_request_error',
            },
          });
          return;
        }

        const dims = mode.fixedEmbeddingDims ?? reqDims ?? 768;
        const rawInput = body.input;
        const texts: string[] = Array.isArray(rawInput)
          ? rawInput.map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
          : [typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput ?? '')];

        requests.push({
          id: `mock-req-${++reqSeq}`,
          timestamp: new Date().toISOString(),
          method,
          path: rawPath,
          kind: 'embeddings',
          source: 'http',
          model,
          schemaName: null,
          responseFormatType: null,
          stream: false,
          dimensionsParam: reqDims,
          promptSnippet: (texts[0] ?? '').slice(0, 160),
          statusCode: 200,
        });

        sendJson(res, 200, {
          object: 'list',
          model,
          data: texts.map((text, index) => ({
            object: 'embedding',
            index,
            embedding: computeTopicSensitiveEmbedding(text, dims),
          })),
          usage: {
            prompt_tokens: texts.length * 8,
            total_tokens: texts.length * 8,
          },
        });
        return;
      }

      // --- 4. Gemini Native REST (/v1beta/models...) ---
      if (rawPath === '/v1beta/models' && method === 'GET') {
        sendJson(res, 200, {
          models: [
            { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent'] },
          ],
        });
        return;
      }

      if (rawPath.startsWith('/v1beta/models/') && method === 'POST') {
        const body = await readJsonBody(req);
        const simErr = consumeSimulatedError();
        if (simErr !== null) {
          sendJson(res, simErr, { error: { code: simErr, message: `Simulated Gemini error ${simErr}` } });
          return;
        }

        if (rawPath.endsWith(':embedContent') || rawPath.endsWith(':batchEmbedContents')) {
          const dims = mode.fixedEmbeddingDims ?? 768;
          if (Array.isArray(body.requests)) {
            const embeddings = body.requests.map((r) => {
              const parsed = parseGeminiContents({
                contents: [(r as Record<string, unknown>).content],
              });
              return { values: computeTopicSensitiveEmbedding(parsed.fullText, dims) };
            });
            requests.push({
              id: `mock-req-${++reqSeq}`,
              timestamp: new Date().toISOString(),
              method,
              path: rawPath,
              kind: 'gemini_embed',
              source: 'http',
              model: rawPath,
              schemaName: null,
              responseFormatType: null,
              stream: false,
              dimensionsParam: dims,
              promptSnippet: '',
              statusCode: 200,
            });
            sendJson(res, 200, { embeddings });
            return;
          }

          const parsed = parseGeminiContents({ contents: [body.content] });
          requests.push({
            id: `mock-req-${++reqSeq}`,
            timestamp: new Date().toISOString(),
            method,
            path: rawPath,
            kind: 'gemini_embed',
            source: 'http',
            model: rawPath,
            schemaName: null,
            responseFormatType: null,
            stream: false,
            dimensionsParam: dims,
            promptSnippet: parsed.fullText.slice(0, 160),
            statusCode: 200,
          });
          sendJson(res, 200, {
            embedding: { values: computeTopicSensitiveEmbedding(parsed.fullText, dims) },
          });
          return;
        }

        const genCfg =
          body.generationConfig && typeof body.generationConfig === 'object'
            ? (body.generationConfig as Record<string, unknown>)
            : {};
        const schema =
          (genCfg.responseJsonSchema as JsonSchemaNode | undefined) ??
          (genCfg.responseSchema as JsonSchemaNode | undefined) ??
          null;
        const parsed = parseGeminiContents(body);
        const out = synthesizeStructuredPayload({
          schemaName: null,
          schema,
          fullPromptText: parsed.fullText,
          userPromptTail: parsed.userTail,
          attachments: parsed.attachments,
          mode,
        });

        requests.push({
          id: `mock-req-${++reqSeq}`,
          timestamp: new Date().toISOString(),
          method,
          path: rawPath,
          kind: 'gemini_generate',
          source: 'http',
          model: rawPath,
          schemaName: null,
          responseFormatType: schema ? 'json_schema' : null,
          stream: false,
          dimensionsParam: null,
          promptSnippet: parsed.userTail.slice(-240),
          statusCode: 200,
        });

        sendJson(res, 200, {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: JSON.stringify(out) }],
              },
              finishReason: 'STOP',
            },
          ],
        });
        return;
      }

      sendJson(res, 404, { error: { message: `Unhandled mock route: ${method} ${rawPath}` } });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: { message: `Mock LLM internal error: ${msg}` } });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const port = addr.port;
  const origin = `http://127.0.0.1:${port}`;
  const baseUrl = `${origin}/v1`;

  return {
    port,
    origin,
    baseUrl,
    getMode(): MockLlmMode {
      return { ...mode };
    },
    setMode(patch: Partial<MockLlmMode>): MockLlmMode {
      mode = { ...mode, ...patch };
      return { ...mode };
    },
    resetMode(): MockLlmMode {
      mode = { ...DEFAULT_MODE };
      return { ...mode };
    },
    getRequests(): MockLlmRecordedRequest[] {
      return [...requests];
    },
    clearRequests(): void {
      requests.length = 0;
    },
    resetAll(): void {
      mode = { ...DEFAULT_MODE };
      requests.length = 0;
    },
    synthesizeDirect(input): unknown {
      return synthesizeStructuredPayload({
        schemaName: input.schemaName ?? null,
        schema: input.schema ?? null,
        fullPromptText: input.promptText,
        userPromptTail: input.promptText.slice(-1200),
        attachments: input.attachments ?? [],
        mode,
      });
    },
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

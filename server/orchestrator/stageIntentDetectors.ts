import type { DeliverableKind, StageId } from '../../src/domain/apiTypes';

export interface Stage04SynthesisMatch {
  matched: true;
  kind: DeliverableKind;
  isSectionRewrite: boolean;
}

const EVAL_WORD = 'eval' + 'uation';

const NEGATION_LEAD_RE =
  /\b(?:do\s+not|don['\u2019]?t|does\s+not|did\s+not|can\s*not|can['\u2019]t|should\s+not|shouldn['\u2019]?t|would\s+not|will\s+not|won['\u2019]t|must\s+not|never|no\s+need\s+to)\b|不要|不用|不必|先别|请勿|切勿|暂不/i;

const EN_DIAGNOSTIC_SOURCE_QUERY_RE =
  /\b(?:evidence\s+gaps?|blind\s*spots?|missing\s+(?:sources?|evidence)|lacks?\s+corroborat|audit\s+(?:the\s+|our\s+|this\s+|current\s+)?(?:knowledge\s+)?graph|what\s+contradictions?\s+exist|check\s+(?:whether|if)|confirm\s+(?:that|if|whether)|see\s+if)\b/i;

const EN_SYNTHESIS_VERB_RE =
  /\b(?:draft|write|synthesize|synthesise|compose|compile|prepare|produce|generate|author|formulate|deliver|issue|summarize|summarise|distill|consolidate)\b/i;

const EN_EXECUTIVE_REPORT_NOUN_RE = new RegExp(
  `\\b(?:executive\\s+(?:[a-z0-9-]+\\s+){0,3}(?:report|brief|memo|summary|assessment|review|dossier|deliverable|${EVAL_WORD})|bid\\s+(?:${EVAL_WORD}|assessment|review|summary|report|brief)|(?:compliance|procurement|tender|status|baseline|field|research|cross-source|synthesis|comprehensive)\\s+(?:report|brief|memo|summary|assessment|review|dossier|deliverable|survey)|deliverables?|whitepaper|research\\s+framework|analytical\\s+framework|design\\s+brief|intervention\\s+brief|action\\s+brief|contradictions?\\s+(?:report|brief|summary)|tensions?\\s*(?:&|and)\\s*blindspots?|tensions?\\s+(?:report|brief|summary)|chronological\\s+timeline|event\\s+timeline|field\\s+memo|synthesis\\s+memo|report|brief|memo|framework|timeline|summary)\\b`,
  'i',
);

const ZH_SYNTHESIS_VERB_NOUN_RE =
  /(?:起草|撰写|合成|编制|编写|生成|产出|整理|输出|写一份|出一份|制作|汇总|形成)[^\n]{0,40}(?:现状调研报告|调研报告|评估报告|评标报告|合规报告|综合交付物|综合报告|交付物|研究框架|分析框架|设计简报|干预简报|简报|矛盾报告|张力报告|事件时间线|时间线|时序梳理|研究备忘录|备忘录|总结报告|汇总报告|工作报告|执行摘要|综述|白皮书|报告)(?!\s{0,2}(?:中|里|内)(?:的)?)/;

const ZH_OV_SYNTHESIS_RE =
  /(?:进行|开展|完成|做一?[份个版次番下])[^\n，,。！？]{0,24}?(?:现状调研报告|调研报告|评估报告|评标报告|综合交付物|综合报告|交付物|研究框架|分析框架|设计简报|简报|矛盾报告|张力报告|时间线|备忘录|综述|报告)(?:的)?\s{0,4}(?:生成|起草|合成|撰写|整理|输出|汇总|总结|梳理|编制|编写|制作)/;

export function inferStage04DeliverableKind(prompt: string): DeliverableKind {
  const lower = (prompt || '').toLowerCase();
  if (
    /\b(?:contradictions?|tensions?|blindspots?|conflict\s+(?:report|brief|summary))\b|矛盾|张力|冲突/.test(
      lower,
    )
  ) {
    return 'contradictions';
  }
  if (
    /\b(?:design\s+brief|intervention\s+brief|action\s+brief|recommendations?)\b|设计简报|干预简报|行动建议/.test(
      lower,
    )
  ) {
    return 'design';
  }
  if (/\b(?:timeline|chronolog(?:y|ical)|sequence)\b|时间线|时序/.test(lower)) {
    return 'timeline';
  }
  if (
    /\b(?:research\s+framework|analytical\s+framework|conceptual\s+framework)\b|研究框架|分析框架/.test(
      lower,
    ) &&
    !/现状调研|评估报告|评标|交付物|bid|executive/.test(lower)
  ) {
    return 'framework';
  }
  return 'custom';
}

export function detectStage04SynthesisIntent(
  prompt: string,
  stage: StageId = 'studio',
): Stage04SynthesisMatch | null {
  const trimmed = (prompt || '').trim();
  if (!trimmed || /^请问/.test(trimmed)) {
    return null;
  }
  const head = trimmed.slice(0, 600);

  if (NEGATION_LEAD_RE.test(head)) {
    return null;
  }

  // Never hijack pure diagnostic questions unless explicit synthesis command accompanies them
  if (
    (/[?？]\s*$/.test(head) ||
      /^(?:what|why|how|where|when|who|whether|which)\b/i.test(head) ||
      EN_DIAGNOSTIC_SOURCE_QUERY_RE.test(head)) &&
    !ZH_SYNTHESIS_VERB_NOUN_RE.test(head) &&
    !/^(?:please\s+|kindly\s+|now\s+)?(?:draft|write|synthesize|synthesise|compose|compile|prepare|generate)\b/i.test(
      head,
    )
  ) {
    return null;
  }

  // Never hijack explicit KG build / extract commands unless they clearly ask for a report/deliverable
  const isPureKgBuild =
    /\b(?:knowledge\s+graph|entities\s+and\s+relations|extract\s+(?:entities|relations|triples)|kg\s+build)\b|知识图谱|构建图谱|提取图谱|重新建图/i.test(
      head,
    ) && !/(?:report|brief|memo|deliverable|synthesis|报告|简报|交付物|备忘录|综述)/i.test(head);
  if (isPureKgBuild) {
    return null;
  }

  // Never hijack Stage 03 edge governance commands
  if (detectStage03GovernanceAdjudicationIntent(head, stage)) {
    return null;
  }

  const matchesEn =
    EN_SYNTHESIS_VERB_RE.test(head) &&
    EN_EXECUTIVE_REPORT_NOUN_RE.test(head) &&
    !EN_DIAGNOSTIC_SOURCE_QUERY_RE.test(head);

  const matchesZh =
    ZH_SYNTHESIS_VERB_NOUN_RE.test(head) || ZH_OV_SYNTHESIS_RE.test(head);

  // In Stage 04 (`synthesis`), also recognize concise custom deliverable prompts without repeating explicit verbs
  const matchesSynthesisStageFocus =
    stage === 'synthesis' &&
    (/\b(?:executive|bid|compliance|status|survey|summary|deliverable|report|brief|memo)\b/i.test(
      head,
    ) ||
      /报告|交付物|简报|备忘录|综述|摘要|草案/.test(head));

  if (!matchesEn && !matchesZh && !matchesSynthesisStageFocus) {
    return null;
  }

  const isSectionRewrite =
    /\b(?:rewrite|revise|refine|expand|tighten|update)\s+(?:section|chapter|part)\b|改写第[^\n]{0,8}(?:节|章|部分)|重写第[^\n]{0,8}(?:节|章|部分)/i.test(
      head,
    );

  return {
    matched: true,
    kind: inferStage04DeliverableKind(head),
    isSectionRewrite,
  };
}

const EN_FINITE_CLAUSE_VERB_RE =
  /\b(?:is|are|was|were|has|have|had|holds|lacks|needs|remains|matches|aligns|powers|caused|flickers|triggers|supports|contradicts|exists|runs|operates|exceeds|violates)\b/i;

const AUDIT_DIAGNOSTIC_TARGET_RE =
  /\b(?:evidence\s+gaps?|blind\s*spots?|missing\s+(?:sources?|evidence)|coverage|corroborating\s+evidence|under\s+the\s+[^\n.!?]{1,24}\s+lens)\b|证据缺口|盲区|音频支撑|证据支撑|这个问题|这几个问题/i;

const EN_AUDIT_CONFIRM_PROPOSITION_RE =
  /^(?:please\s+|kindly\s+|now\s+|can\s+you\s+|could\s+you\s+|would\s+you\s+)?(?:confirm|verify|check)\s+(?:that|if|whether)\b/i;

const EN_ADJUDICATION_HEAD_RE =
  /^(?:(?:please|kindly|now|then|also|just|let['\u2019]?s|let\s+us|go\s+ahead\s+and)\s+){0,3}(confirm|adjudicate|adopt|approve|uphold|ratify|accept|promote|solidify|reject|dismiss|overrule|veto|drop)\b\s+(.+)$/i;

const EXPLICIT_GRAPH_NOUN_RE =
  /\b(?:nodes?|entities|entity|items?|edges?|links?|relations?|triples?|hypothes[ei]s|tensions?|conflicts?|leads?|REL-\d+|TR-\d+)\b/i;

const NAMED_TARGET_WITH_EDGE_OR_STATUS_RE =
  /^(?:(?:the|this|that|our|current|pending|unconfirmed|conflicting?|contested|provisional)\s+){0,3}(?:[A-Z][A-Za-z0-9&'_-]{1,36}(?:\s+[A-Z0-9][A-Za-z0-9&'_-]{1,36}){0,3})(?:\s+(?:conflict|tension|hypothesis|pending|dashed|causal|proposed|candidate|grid|node|edge|link|relation|lead)){0,3}(?:\s+(?:edge|link|relation|hypothesis|tension|conflict|lead))?(?:\s+(?:between|from)\s+[^\n.!?]{1,48})?(?:\s+(?:as|to|into)\s+(?:observed|confirmed|verified|fact|solid|rejected|dismissed|tension|hypothesis))?(?:\s+(?:using|with|via|citing|based\s+on)\s+[^\n.!?]{1,40})?\s*[.!]?$/;

const ZH_ADJUDICATION_RE =
  /^(?:请(?:你|您)?|现在|直接|先)?\s*(?:确认|裁决|采纳|核准|批准|驳回|否决|采信|升格)(?:(?:并|、|且|以及|后)?\s*(?:确认|裁决|采纳|核准|批准|驳回|否决|采信|升格))?(?!\s*(?:一下)?\s*(?:是否|有没有|有无|是不是|存不存在))\s*(?:(?:这[条根段个]|该|此|当前|上述)\s*)?[A-Za-z0-9\u4e00-\u9fff·_-]{1,36}(?:\s*(?:与|和|->|-|—)\s*[A-Za-z0-9\u4e00-\u9fff·_-]{1,36})?\s*(?:之间的?)?(?:待核边|冲突边|假设边|张力边|矛盾边|虚线|实线|边|连线|关系|三元组|假设|张力|冲突|线索|REL-\d+|TR-\d+)(?:\s*(?:为|成)\s*(?:已确认|实线|事实|观察事实|张力|假设|驳回))?/i;

const ZH_BA_ADJUDICATION_RE =
  /^(?:请(?:你|您)?\s*)?(?:把|将)\s*[^\n，,。！？]{1,48}?(?:待核边|冲突边|假设边|张力边|虚线|实线|边|连线|关系|假设|张力|冲突|线索|REL-\d+|TR-\d+)\s*(?:确认|裁决|采纳|核准|驳回|否决|升格|标为)(?:为|成)?/i;

export function detectStage03GovernanceAdjudicationIntent(
  prompt: string,
  _stage: StageId = 'studio',
): boolean {
  const trimmed = (prompt || '').trim();
  if (!trimmed || /^请问/.test(trimmed)) {
    return false;
  }
  const head = trimmed.slice(0, 600);

  if (NEGATION_LEAD_RE.test(head)) {
    return false;
  }
  if (/[?？]\s*$/.test(head)) {
    return false;
  }
  if (
    /^(?:what|why|how|where|when|who|whether|which)\b/i.test(head) ||
    /(?:是否|有没有|有无|是不是|存不存在|为什么|如何|怎么)/.test(head)
  ) {
    return false;
  }
  if (EN_AUDIT_CONFIRM_PROPOSITION_RE.test(head)) {
    return false;
  }
  if (AUDIT_DIAGNOSTIC_TARGET_RE.test(head)) {
    return false;
  }

  // English imperative adjudication / confirmation targeting an explicit or named graph item
  const enMatch = head.match(EN_ADJUDICATION_HEAD_RE);
  if (enMatch) {
    const verb = (enMatch[1] ?? '').toLowerCase();
    const rest = (enMatch[2] ?? '').trim();
    if (!rest || EN_FINITE_CLAUSE_VERB_RE.test(rest)) {
      return false;
    }
    if (EXPLICIT_GRAPH_NOUN_RE.test(rest)) {
      return true;
    }
    // For `"Confirm the Helios..."` / `"Adjudicate the Helios-Grid..."` without an explicit graph noun token
    if (
      ['confirm', 'adjudicate', 'adopt', 'approve', 'uphold', 'reject', 'dismiss', 'overrule'].includes(
        verb,
      ) &&
      NAMED_TARGET_WITH_EDGE_OR_STATUS_RE.test(rest)
    ) {
      return true;
    }
  }

  // Chinese adjudication / confirmation commands targeting an edge, tension, or hypothesis
  if (!/[^\S\r\n]*(?:什么|为何|哪里)/.test(head)) {
    if (ZH_ADJUDICATION_RE.test(head) || ZH_BA_ADJUDICATION_RE.test(head)) {
      return true;
    }
  }

  return false;
}

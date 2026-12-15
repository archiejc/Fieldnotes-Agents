import type { DeliverableKind, GeneratedArtifact, StageId } from '../../src/domain/apiTypes';

export interface Stage04SynthesisMatch {
  matched: true;
  kind: DeliverableKind;
  isSectionRewrite: boolean;
  inferredSectionIndex: number | null;
}

export interface TurnWritePolicy {
  readOnly: boolean;
  reason: string | null;
}

const EVAL_WORD = 'eval' + 'uation';

const QUOTED_SPAN_RE =
  /"[^"\n]{0,180}"|\u201c[^\u201d\n]{0,180}\u201d|\u300c[^\u300d\n]{0,180}\u300d|\u300e[^\u300f\n]{0,180}\u300f/g;

function stripQuotedSpans(raw: string): string {
  return (raw || '').replace(QUOTED_SPAN_RE, ' ');
}

const AFFIRMATIVE_SLICE_EXCLUSION_LEAD_EN =
  /^(?:please\s+|kindly\s+|now\s+)?(?:filter|focus|scope|narrow|keep\s+only|show\s+only)\b[^.!?\n]{0,60}(?:,|\band\b)\s*(?:do\s+not|don['\u2019]?t)\s+(?:include|show|keep)\s+[^.!?\n]{0,40}\b(?:slices?|sources?|presets?|images?|audio|video|documents?)\b\s*[.!]?$/i;

const AFFIRMATIVE_SLICE_EXCLUSION_LEAD_ZH =
  /^(?:请\s*)?(?:只保留|只看|筛选|过滤|聚焦)[^。！？\n]{0,40}[，,]?\s*(?:不要|排除|剔除|不含)[^。！？\n]{0,24}(?:图片|图像|照片|视频|音频|录音|文本|文档|预设|切片|素材)[。！\s]*$/;

const NEGATED_DIRECTIVE_EN_RE =
  /(?:^|[\s,;:(])(?:do\s+not|don['\u2019]?t|does\s+not|doesn['\u2019]?t|did\s+not|didn['\u2019]?t|can\s*not|can['\u2019]t|could\s+not|couldn['\u2019]?t|should\s+not|shouldn['\u2019]?t|will\s+not|won['\u2019]?t|would\s+not|wouldn['\u2019]?t|must\s+not|mustn['\u2019]?t|never|not\s+yet|no\s+need\s+to|not\s+to|refrain\s+from|hold\s+off(?:\s+on)?|postpone|defer|delay|skip)\s+(?:(?:[a-z']+\s+){0,3})?(?:confirm(?:ing)?|adjudicat(?:e|ing)|adopt(?:ing)?|approv(?:e|ing)|uphold(?:ing)?|ratif(?:y|ying)|accept(?:ing)?|promot(?:e|ing)|solidif(?:y|ying)|reject(?:ing)?|dismiss(?:ing)?|overrul(?:e|ing)|veto(?:ing)?|verif(?:y|ying)|delet(?:e|ing)|remov(?:e|ing)|drop(?:ping)?|merg(?:e|ing)|combin(?:e|ing)|unif(?:y|ying)|consolidat(?:e|ing)|deduplicat(?:e|ing)|renam(?:e|ing)|relabel(?:ing)?|retyp(?:e|ing)|reclassif(?:y|ying)|mark(?:ing)?|set(?:ting)?|chang(?:e|ing)|link(?:ing)?|connect(?:ing)?|add(?:ing)?|creat(?:e|ing)|build(?:ing)?|rebuild(?:ing)?|extract(?:ing)?|re-extract(?:ing)?|populat(?:e|ing)|induc(?:e|ing)|evolv(?:e|ing)|extend(?:ing)?|generat(?:e|ing)|draft(?:ing)?|writ(?:e|ing)|synthesiz(?:e|ing)|synthesising|compos(?:e|ing)|compil(?:e|ing)|prepar(?:e|ing)|produc(?:e|ing)|rewrit(?:e|ing)|revis(?:e|ing)|refin(?:e|ing)|expand(?:ing)?|tighten(?:ing)?|updat(?:e|ing)|edit(?:ing)?|modif(?:y|ying)|run(?:ning)?|execut(?:e|ing)|mutat(?:e|ing))\b/i;

const NEGATED_LEADING_CLAUSE_EN_RE =
  /^(?:(?:please|for\s+now|right\s+now|at\s+this\s+stage|just|no,)\s*,?\s*)*(?:do\s+not|don['\u2019]?t|never|no\s+need\s+to|hold\s+off|refrain\s+from|postpone|defer|delay)\b/i;

const NEGATED_DIRECTIVE_ZH_RE =
  /(?:请勿|切勿|勿|先不要|暂不要?|暂时不要|目前不要|先别|别|禁止|暂缓|推迟|延后|搁置|(?<![能可要用需该应])(?:不要|不用|不必|不需要|不能|不可以|不可|不该|不应该|不应|不准|不得)|无需|无须|无法|尚未|还未|未曾|暂不)\s*(?:再|先|急着|直接|马上去|去|随便|轻易|贸然)?(?:(?:把|将|对)\s*[^\n，,。！？]{0,36})?(?:确认|裁决|采纳|核准|批准|驳回|否决|采信|升格|核实|验证|删除|删掉|删了|移除|剔除|忽略|合并|归并|重命名|改名|改类|改写|重写|修改|润色|扩写|精修|生成|合成|起草|撰写|编制|编写|制作|构建|建立|归纳|演化|扩展|添加|新增|执行|写入|标为|标记为)/;

const NEGATED_LEADING_CLAUSE_ZH_RE =
  /^(?:请\s*)?(?:先不要|暂不要?|暂时不要|目前不要|请勿|切勿|不要|不用|不必|先别|别|暂缓|推迟|延后|搁置)/;

export function hasNegatedDirective(prompt: string): boolean {
  const head = (prompt || '').trim().slice(0, 600);
  if (!head) return false;
  if (
    AFFIRMATIVE_SLICE_EXCLUSION_LEAD_EN.test(head) ||
    AFFIRMATIVE_SLICE_EXCLUSION_LEAD_ZH.test(head)
  ) {
    return false;
  }
  const unquoted = stripQuotedSpans(head);
  return (
    NEGATED_DIRECTIVE_EN_RE.test(unquoted) ||
    NEGATED_LEADING_CLAUSE_EN_RE.test(unquoted) ||
    NEGATED_DIRECTIVE_ZH_RE.test(unquoted) ||
    NEGATED_LEADING_CLAUSE_ZH_RE.test(unquoted)
  );
}

const EN_CLAUSE_SUBORDINATOR_RE =
  /\b(?:if|unless|until|when|whenever|once(?!\s+and\s+for\s+all\b)|after|before|prior\s+to|as\s+soon\s+as|pending(?!\s+(?:(?:conflict(?:ing)?|tension|hypothesis|dashed|causal|unconfirmed|provisional)\s+)*(?:edges?|links?|relations?|triples?|hypothes[ei]s|tensions?|conflicts?|nodes?|items?)\b)|awaiting|subject\s+to|provided(?:\s+that)?|contingent\s+on|conditioned\s+on|upon|without)\b/i;

const EN_APPROVAL_OR_CONSENT_ROOT_RE =
  /\b(?:approv\w*|agree\w*|consent\w*|permi\w*|authori[sz]\w*|sign(?:s|ed|ing)?[-\s]?off|clear(?:s|ed|ing|ance)?|endors\w*|review\w*|green[-\s]?light\w*|go[-\s]?ahead)\b/i;

const EN_WITH_APPROVAL_PHRASE_RE =
  /\bwith\b[^.!?;,\n]{0,60}\b(?:approv\w*|agree\w*|consent\w*|permi\w*|authori[sz]\w*|sign(?:s|ed|ing)?[-\s]?off|clear(?:ed|ance)|endors\w*)\b|\bonly\s+with\b[^.!?\n]{0,60}\b(?:clear\w*|review\w*)\b/i;

const EN_GENERAL_DEFERRED_CLAUSE_RE =
  /\b(?:only\s+(?:after|when|if|once)|not\s+until|wait\s+(?:until|for)|unless\b|if\s+(?:it|this|that|the|we|i|you|they|there|evidence|logs?|slices?|nodes?|edges?|relations?)\b|(?:after|once(?!\s+and\s+for\s+all\b)|when|until)\s+(?:[^\n.!?]{0,48}\s+)?\b(?:verif(?:y|ied|ication)|validat(?:e|ed|ion)|inspect(?:ed|ion)|audit(?:ed)?|confirm(?:ed|ation)|check(?:ed)?|corroborat(?:e|ed)|complete[ds]?|arrive[ds]?|ready)\b|before\s+(?:we\s+|you\s+|i\s+|they\s+)?(?:confirm|adjudicate|approve|adopt|verify|promote|delete|remove|merge|rewrite|revise|synthesize|synthesise|draft|generate)\b|(?:may|might|could)\s+\w+\b[^\n.!?]{0,48}\blater\b)/i;

const ZH_APPROVAL_DEFERRED_RE =
  /(?:同意|批准|审批|核准|许可|点头|签字|审核|复核|授权)(?:通过)?(?:之?后|以后|后再|后|再|之?前|以前|前)|(?:在|等|等到|待|经|需经|须经|未经|获|获得|征得|得到|直到)[^，。；！？\n]{0,24}(?:同意|批准|审批|核准|许可|点头|签字|授权)/;

const ZH_CONDITIONAL_LEAD_RE =
  /(?:如果|假如|假若|若是?|要是|倘若|除非|万一|只有|仅在|唯有|一旦|只要|直到|需经|须经|未经|待(?!(?:核|考))|等(?:到)?)/;

const ZH_APPROVAL_ROOT_RE =
  /(?:同意|批准|审批|核准|许可|点头|签字|审核|复核|授权)/;

const ZH_GENERAL_DEFERRED_RE =
  /(?:(?:只有|仅)\s*在[^\n。！？]{1,36}(?:后|之后)|(?:待(?!核(?:边|连线|关系|假设|张力|线索|节点)|考)|等|等到)[^\n，,。！？]{1,36}(?:后|之后|完|毕)\s*(?:再|才)?|(?:复核|审核|审查|核实|验证|检查|讨论|确认证据)[^\n，,。！？]{0,16}(?:后|之后)\s*再|(?:之后|以后|稍后|回头)\s*再\s*(?:确认|裁决|采纳|核准|批准|驳回|删除|合并|改写|重写|生成|合成|起草)|(?:如果|假如|假若|若是?|要是|倘若|除非|万一)\s*[^\n。！？]{1,40}|(?:之后|以后|稍后)\s*(?:再说|再定|处理))/;

export function hasConditionalOrDeferredQualifier(prompt: string): boolean {
  const head = (prompt || '').trim().slice(0, 600);
  if (!head) return false;
  const unquoted = stripQuotedSpans(head);
  if (
    EN_WITH_APPROVAL_PHRASE_RE.test(unquoted) ||
    EN_GENERAL_DEFERRED_CLAUSE_RE.test(unquoted) ||
    ZH_APPROVAL_DEFERRED_RE.test(unquoted) ||
    ZH_GENERAL_DEFERRED_RE.test(unquoted)
  ) {
    return true;
  }
  for (const sentence of unquoted.split(/[.!?\n。！？]+/)) {
    if (!sentence.trim()) continue;
    if (EN_CLAUSE_SUBORDINATOR_RE.test(sentence) && EN_APPROVAL_OR_CONSENT_ROOT_RE.test(sentence)) {
      return true;
    }
    if (ZH_CONDITIONAL_LEAD_RE.test(sentence) && ZH_APPROVAL_ROOT_RE.test(sentence)) {
      return true;
    }
  }
  return false;
}

const NOMINAL_DRAFT_MODIFIER_PREFIX_RE =
  /\b(?:the|this|that|these|those|a|an|my|our|your|his|her|their|its|current|existing|latest|previous|prior|earlier|saved|generated|initial|preliminary|rough|first|second|final|new|working|of|in|on|for|about|from|into|with|within|under|as)\s+$/i;

const IMPERATIVE_DRAFT_LEAD_PREFIX_RE =
  /(?:^|[;:]|,\s*(?:(?:please|kindly|now|and|then)\s+)*)$|(?:^|[;:,]\s*|\b)(?:(?:please|kindly|now|just|simply|briefly|quickly|also|go\s+ahead\s+and|let['\u2019]?s|let\s+us|help\s+(?:me|us)?(?:\s+to)?|(?:can|could|would|will|may)\s+you)\s*,?\s*)+$|\buse\s+[^.!?\n]{1,64}\s+to\s+$|\b(?:(?:in|under|within|using|based\s+on|according\s+to|from)\s+[^.!?\n,]{1,48},\s*|(?:(?:please|now)\s+)?(?:switch|change)\s+(?:to\s+)?(?:the\s+)?[^.!?\n,]{1,36}\s+lens(?:\s+(?:and|then|,)\s*|\s+to\s+))(?:(?:please|kindly|now|just)\s+)*$/i;

const SUBJECT_DRAFT_PREDICATE_SUFFIX_RE =
  /^\s+(?:v\d+\s+)?(?:(?:report|brief|memo|deliverable|framework|timeline|summary|section|chapter|document|version)\s+)?(?:is|are|was|were|looks?|looked|seems?|seemed|appears?|appeared|sounds?|feels?|reads?|remains?|stays?|has|have|had|lacks?|needs?|contains?)\b/i;

export function hasImperativeDraftVerb(unquoted: string): boolean {
  for (const match of unquoted.matchAll(/\bdraft\b/gi)) {
    const idx = match.index ?? 0;
    const prefix = unquoted.slice(0, idx);
    const afterDraft = unquoted.slice(idx + match[0].length);
    if (!/^\s+\S/.test(afterDraft)) continue;
    if (NOMINAL_DRAFT_MODIFIER_PREFIX_RE.test(prefix)) continue;
    if (SUBJECT_DRAFT_PREDICATE_SUFFIX_RE.test(afterDraft)) continue;
    if (IMPERATIVE_DRAFT_LEAD_PREFIX_RE.test(prefix)) {
      return true;
    }
  }
  return false;
}

const EN_PRIMARY_SYNTHESIS_OR_REWRITE_RE = new RegExp(
  `^(?:(?:in|under|within|using|based\\s+on)\\s+[^.!?\\n]{1,48},\\s*)?(?:(?:please|kindly|now|just|simply|briefly|quickly|go\\s+ahead\\s+and|(?:can|could|would|will)\\s+you|let['\\u2019]?s|let\\s+us)\\s*,?\\s*|use\\s+[^.!?\\n]{1,48}\\s+to\\s+)*(?:(?:rewrite|revise|update|refine|expand|tighten|edit|polish)\\s+(?:section|chapter|part)\\b|(?:redraft|write|rewrite|generate|regenerate|rebuild|synthesize|synthesise|create|compose|compile|prepare|produce|build|author|formulate|deliver|issue|revise|refine|update|edit|polish|distill|consolidate|(?:summarize|summarise)(?!\\s+(?:what\\b|(?:(?:the|this|that|our)\\s+)?(?:existing|current|latest|generated|saved)\\b)))\\b[\\s\\S]{0,80}\\b(?:executive\\s+(?:[a-z0-9-]+\\s+){0,3}(?:report|brief|memo|summary|assessment|review|dossier|deliverable|${EVAL_WORD})|bid\\s+(?:${EVAL_WORD}|assessment|review|summary|report|brief)|(?:compliance|procurement|tender|status|baseline|field|research|cross-source|synthesis|comprehensive)\\s+(?:report|brief|memo|summary|assessment|review|dossier|deliverable|survey)|deliverables?|whitepaper|research\\s+framework|analytical\\s+framework|design\\s+brief|intervention\\s+brief|action\\s+brief|contradictions?\\s+(?:report|brief|summary)|tensions?\\s*(?:&|and)\\s*blindspots?|tensions?\\s+(?:report|brief|summary)|chronological\\s+timeline|event\\s+timeline|field\\s+memo|synthesis\\s+memo|report|brief|memo|framework|timeline|summary|draft)\\b)`,
  'i',
);

const ZH_PRIMARY_SYNTHESIS_OR_REWRITE_RE =
  /^(?:(?:在|从|基于|结合|根据|使用|利用|用|通过)[^\n，,。！？]{1,34}?(?:(?:视角|透镜|课题|项目|工作区|图谱|阶段)(?:下|中|里|内|上)?[，,\s]{0,4}|[，,]\s{0,4}))?(?:请(?:你|您)?|麻烦(?:你|您)?|能否|可以|能不能|可不可以|能帮我)?\s*(?:(?:定向)?(?:精修|改写|重写|修改|润色|扩写|更新)[^\n。！？]{0,140}?第\s*[0-9一二三四五六七八九十两]{1,4}\s*[节章段部分]|(?:起草|撰写|合成|编制|编写|生成|重新生成|产出|整理|输出|写一份|出一份|制作|汇总|形成|总结(?:成)?|梳理|重写|改写|精修|修改|更新|润色)[^\n]{0,40}(?:现状调研报告|调研报告|评估报告|评标报告|合规报告|综合交付物|综合报告|交付物|研究框架|分析框架|设计简报|干预简报|简报|矛盾报告|张力报告|事件时间线|时间线|时序梳理|研究备忘录|备忘录|总结报告|汇总报告|工作报告|执行摘要|综述|白皮书|草案|报告)(?!\s{0,2}(?:中|里|内)(?:的)?)|(?:进行|开展|完成|做一?[份个版次番下])[^\n，,。！？]{0,24}?(?:现状调研报告|调研报告|评估报告|评标报告|综合交付物|综合报告|交付物|研究框架|分析框架|设计简报|简报|矛盾报告|张力报告|时间线|备忘录|综述|报告)(?:的)?\s{0,4}(?:生成|起草|合成|撰写|整理|输出|汇总|总结|梳理|编制|编写|制作))/;

const EN_REPORT_EXPLANATION_RE =
  /\b(?:walk\s+(?:me|us)\s+through|talk\s+(?:me|us)\s+through|tell\s+(?:me|us)\s+(?:what|about|how|why)|what\s+(?:does|did|is)\s+(?:the|this|that|our|current|latest|existing)?\s*(?:report|deliverable|brief|memo|framework|timeline|summary|section|chapter)|what['\u2019]?s\s+in\s+(?:the|this|that|our)\s+(?:report|deliverable|brief|memo|framework|timeline|section)|(?:need|want|looking\s+for|give\s+(?:me|us))\s+(?:an?\s+|the\s+|some\s+)?(?:explanation|overview|walkthrough|breakdown|clarification|interpretation|readout)\s+(?:of|on|for|about)\b|i\s+(?:(?:just|only|simply|merely)\s+)?(?:want|need|would\s+like)\s+to\s+(?:know|understand|see|read|view|review|inspect|check)\b|(?:summarize|summarise)\s+(?:what\s+)?(?:(?:the|this|that|our)\s+)?(?:existing|current|latest|generated|saved)\s+(?:report|deliverable|brief|memo|draft|version|section|chapter))\b/i;

const EN_EXPLAIN_ARTIFACT_NOUN_RE =
  /^(?:(?:please|kindly|now|just|simply|only|briefly|quickly|merely|(?:can|could|would|will)\s+you)\s*,?\s*)*(?:explain|describe|interpret|clarify|review|read|view|show(?:\s+(?:me|us))?|inspect|(?:summarize|summarise)\s+what\s+is\s+in|walk\s+(?:me|us)\s+through|tell\s+(?:me|us)\s+about)\b[\s\S]{0,60}\b(?:report|deliverable|brief|memo|framework|timeline|summary|section|chapter|draft|version)\b/i;

const ZH_REPORT_EXPLANATION_RE =
  /(?:(?:我)?(?:只|仅)?想(?:知道|了解|看看|看下|问一下|弄清|搞懂)|告诉我|讲讲|讲一下|说说|说一下|解释(?:一下)?|解读(?:一下)?|说明(?:一下)?|介绍(?:一下)?)[^\n。！？]{0,40}(?:报告|交付物|简报|备忘录|综述|框架|时间线|草案|版本|第\s*[0-9一二三四五六七八九十两]+\s*[节章段部分])|(?:总结|概括|梳理|复述|读一下)(?:一下)?\s*(?:这[份篇版个]|当前|现有|刚才|已有)(?:的)?(?:报告|交付物|简报|备忘录|综述|框架|草案|版本|第\s*[0-9一二三四五六七八九十两]+\s*[节章段部分])|(?:(?:这[份篇版个]|当前|现有|刚才|已有)(?:的)?)?(?:报告|交付物|简报|备忘录|综述|框架|草案|版本|第\s*[0-9一二三四五六七八九十两]+\s*[节章段部分])[^\n。！？]{0,28}(?:写了什么|讲了什么|说了什么|包含什么|有哪些内容|主要内容|核心结论|是什么意思|怎么理解|依据是什么|引用了哪些|来自哪)|(?:只读|仅读|只看|仅看|仅查看|只查看|仅浏览|只浏览|阅读|查看(?:一下)?|浏览(?:一下)?|打开看看|看看|看下|读一读|读下)[^\n。！？]{0,40}(?:报告|交付物|简报|备忘录|综述|框架|时间线|草案|版本|第\s*[0-9一二三四五六七八九十两]+\s*[节章段部分])(?![^\n。！？]{0,16}(?:切片|素材))/;

const DELIVERABLE_NOUN_ONLY_RE =
  /\b(?:reports?|deliverables?|whitepapers?|research\s+framework|analytical\s+framework|design\s+brief|intervention\s+brief|action\s+brief|field\s+memo|synthesis\s+memo|memos?|briefs?|drafts?)\b|(?:现状调研|调研|评估|评标|合规|综合|矛盾|张力|总结|汇总|工作)?报告|交付物|简报|备忘录|综述|白皮书|研究框架|分析框架|草案/i;

const EN_EXPLICIT_WRITE_VERB_RE =
  /\b(?:redraft|write|rewrite|create|synthesize|synthesise|compose|compile|prepare|produce|generate|regenerate|rebuild|build|revise|refine|update|edit|polish|expand|tighten|author|formulate|deliver|issue|summarize|summarise|distill|consolidate|confirm|adjudicate|adopt|approve|uphold|ratify|accept|promote|solidify|reject|dismiss|overrule|veto|verify|delete|remove|drop|merge|combine|unify|deduplicate|rename|relabel|retype|reclassify|mark|set|change|link|connect|add|induce|evolve|extend|extract|re-extract|populate|construct|refresh|audit|run|execute|start|trigger|switch|apply|use|select|activate|project|highlight|filter|focus|scope|narrow|restore|reset|clear|keep\s+only|show\s+only(?!\s+(?:the\s+|this\s+|that\s+)?(?:report|deliverable|brief|memo|framework|timeline|summary|section|chapter|draft|version)\b)|ingest|import|load)\b/i;

const ZH_EXPLICIT_WRITE_VERB_RE =
  /(?:起草|撰写|合成|编制|编写|生成|重新生成|产出|整理|输出|写一份|出一份|制作|汇总|形成|重写|改写|精修|修改|更新|润色|扩写|总结|梳理|确认|裁决|采纳|核准|批准|驳回|否决|采信|升格|核实|验证|删除|删掉|删了|移除|剔除|忽略|合并|归并|重命名|改名|改类|修改类型|归类|标为|标记为|设为|改为|转为|连接|关联|添加|新增|建立|创建|构建|重建|建图|提取|抽取|搭建|填充|刷新|归纳|演化|扩展|审计|切换|切到|切至|换到|换至|换成|应用|采用|启用|使用|高亮|筛选|过滤|聚焦|只保留|只看(?![^\n。！？]{0,40}(?:报告|交付物|简报|备忘录|综述|框架|时间线|草案|版本|第\s*[0-9一二三四五六七八九十两]+\s*[节章段部分]))|恢复|重置|清空|导入|加载|载入|激活)/;

function hasExplicitWorkspaceWriteVerb(unquoted: string): boolean {
  return (
    EN_EXPLICIT_WRITE_VERB_RE.test(unquoted) ||
    hasImperativeDraftVerb(unquoted) ||
    ZH_EXPLICIT_WRITE_VERB_RE.test(unquoted)
  );
}

export function isReportExplanationOrReadOnlyInquiry(prompt: string): boolean {
  const head = (prompt || '').trim().slice(0, 600);
  if (!head) return false;
  const unquoted = stripQuotedSpans(head);
  if (
    EN_REPORT_EXPLANATION_RE.test(unquoted) ||
    EN_EXPLAIN_ARTIFACT_NOUN_RE.test(unquoted) ||
    ZH_REPORT_EXPLANATION_RE.test(unquoted)
  ) {
    return true;
  }
  if (
    EN_PRIMARY_SYNTHESIS_OR_REWRITE_RE.test(unquoted) ||
    (hasImperativeDraftVerb(unquoted) && EN_EXECUTIVE_REPORT_NOUN_RE.test(head)) ||
    ZH_PRIMARY_SYNTHESIS_OR_REWRITE_RE.test(head) ||
    ZH_PRIMARY_SYNTHESIS_OR_REWRITE_RE.test(unquoted)
  ) {
    return false;
  }
  if (DELIVERABLE_NOUN_ONLY_RE.test(unquoted) && !hasExplicitWorkspaceWriteVerb(unquoted)) {
    return true;
  }
  return false;
}

const EN_DIAGNOSTIC_SOURCE_QUERY_RE =
  /\b(?:evidence\s+gaps?|blind\s*spots?|missing\s+(?:sources?|evidence)|lacks?\s+corroborat|audit\s+(?:the\s+|our\s+|this\s+|current\s+)?(?:knowledge\s+)?graph|what\s+contradictions?\s+exist|check\s+(?:whether|if)|(?:confirm|verify|see|determine|ask|know|tell\s+(?:me|us))\s+(?:that|if|whether)\s+(?!(?:[.!?。！？]|$)|\s*(?:to|as|into|under|using|with|citing|in)\b))/i;

const EN_FACTUAL_PREDICATE_OR_WH_RE =
  /\b(?:what|why|how|where|when|who|whom|whose|whether|if|which(?!\s+slices?\b)|is|are|was|were|has|have|had|holds|lacks|needs|remains|matches|aligns|powers|caused|flickers|triggers|supports|contradicts|exists|runs|operates|exceeds|violates|evidence\s+gaps?|blind\s*spots?|corroborat|missing\s+evidence|root\s+cause)\b/i;

const ZH_FACTUAL_QUESTION_PREDICATE_RE =
  /有(?:证据|支撑|依据|来源|记录|问题|冲突|矛盾|盲区|缺口)|无(?:证据|支撑)|成立|属实|正确|准确|真实|存在|合理|可靠|一致|足够|充分|缺失|缺少|是否|有没有|有无|是不是|存不存在|会影响|会导致|为什么|为何|怎么|如何|什么|哪些|哪个|哪条|哪根|哪儿|哪里|多少|谁/;

const POLITE_MODAL_EN_RE =
  /^(?:(?:in|under|within|using|with|according\s+to|from|based\s+on)\s+[^.!?\n]{1,48},\s*)?(?:(?:please|kindly|now)\s+,?\s*)?(?:can|could|would|will|may)\s+you\b/i;

const POLITE_ACTION_VERB_EN_RE =
  /\b(?:filter|focus|scope|narrow|restore|reset|switch|change|set|highlight|add|ingest|write|synthesize|synthesise|compose|compile|prepare|produce|generate|summarize|summarise|rewrite|revise|refine|expand|tighten|update|confirm|adjudicate|adopt|approve|uphold|ratify|accept|promote|solidify|reject|dismiss|overrule|link|connect|(?:use|apply)(?=\s+(?:the\s+)?[^\n.!?]{1,36}\b(?:lens|perspective|view)\b)|verify(?=\s+[^\n.!?]{1,48}\b(?:as|to|into|using|with|citing|backed)\b)|delete|remove|drop|merge|combine|unify|rename|relabel|retype|reclassify|induce|build|rebuild|extract|evolve|extend)\b/i;

const ZH_LEADING_SCOPE_OR_SWITCH_PREFIX_RE =
  /^(?:(?:(?:在|从|基于|结合|根据|使用|利用|用|通过)[^\n，,。！？]{1,30}?(?:(?:视角|透镜|课题|项目|工作区|图谱|阶段)(?:下|中|里|内|上)?[，,\s]{0,4}|[，,]\s{0,4}))|(?:(?:请\s{0,2})?(?:能否|可以|能不能|可不可以|麻烦|劳驾|能帮我|能够帮我|能|能够)?\s*(?:帮我|替我)?\s*(?:切(?:换)?(?:到|至)|换(?:到|至|成))[^\n，,。！？]{1,24}?(?:视角|透镜)\s*(?:并|来|去|[，,])?\s*(?=[\u4e00-\u9fffA-Za-z]{2})))+/;

const POLITE_MODAL_ZH_RE =
  /^(?:(?:在|从|基于|结合|根据|使用|利用|用|通过)[^\n，,。！？]{1,30}?(?:(?:视角|透镜|课题|项目|工作区|图谱|阶段)(?:下|中|里|内|上)?[，,\s]{0,4}|[，,]\s{0,4}))?(?:请\s{0,2})?(?:(?:现在|先)\s{0,2})?(?:能否|可以|能不能|可不可以|麻烦|劳驾|请帮我|请替我|能帮我|能够帮我|(?:能|能够)(?=把|将|删|改|合|重|采|转|设|切|高|筛|只|恢|添|导|归|新|起|生|进|开|完|做|编|写|制|梳|汇|总|整|撰|输|构|提|抽|建|搭|填|一|使|用))/;

const POLITE_ACTION_VERB_ZH_RE =
  /(?:筛选|聚焦|过滤|恢复|切换|切到|切至|换到|换至|换成|高亮|添加|导入|起草|撰写|合成|编制|编写|制作|生成|改写|重写|润色|扩写|精修|删(?:除|掉|了)|移除|合并|归并|重命名|改名|改类|转为|改为|设为|标为|标记为|采信|升格|驳回|否决|裁决|采纳|核准|构建|建立|归纳|演化|(?:使用|用|采用|启用)[^\n，,。！？]{0,24}?(?:视角|透镜)|(?:总结|汇总|整理|输出|整合|梳理)[^\n，,。！？]{0,24}?(?:研究框架|分析框架|框架|设计简报|干预简报|简报|矛盾报告|张力报告|研究报告|调查报告|分析报告|报告|事件时间线|时间线|时序梳理|研究备忘录|备忘录|交付物|综述)(?!\s{0,2}(?:中|里|内)(?:的)?)|(?:进行|开展|完成|做一?[份个版次番下])[^\n，,。！？]{0,24}?(?:现状调研报告|调研报告|评估报告|评标报告|综合交付物|综合报告|交付物|研究框架|分析框架|设计简报|简报|矛盾报告|张力报告|时间线|备忘录|综述|报告)(?:的)?\s{0,4}(?:生成|起草|合成|撰写|整理|输出|汇总|总结|梳理|编制|编写|制作))/;

const EN_LEADING_SCOPE_CLAUSE_RE =
  /^(?:(?:(?:in|under|within|from|based\s+on|according\s+to)\s+[^.!?\n,]{1,48},\s*)|(?:(?:please|now)\s+)?(?:switch|change)\s+(?:to\s+)?(?:the\s+)?[^.!?\n,]{1,36}\s+lens(?:\s+(?:and|then|,)\s*|\s+to\s+))+/i;

const EN_CLAUSE_INITIAL_AUX_INVERSION_RE =
  /^(?:(?:please|kindly|now)\s*,?\s*)?(?:what|why|how|where|when|who|whom|whose|whether|should|shall|is|are|was|were|does|did|has|have|had)\b|^(?:(?:please|kindly|now)\s*,?\s*)?do\b(?!\s+not\b)|^(?:(?:please|kindly|now)\s*,?\s*)?(?:can|could|would|will|may|might)\s+(?!you\b)(?:we|i|this|that|it|the|these|those|our|there|any|an?|[A-Za-z0-9_-]+)\b/i;

export function isUnpunctuatedOrExplicitQuestion(
  prompt: string,
  stage: StageId = 'studio',
): boolean {
  const head = (prompt || '').trim().slice(0, 600);
  if (!head) return false;
  if (/^请问/.test(head)) return true;

  const unquoted = stripQuotedSpans(head);
  const scopeStrippedEn = unquoted.replace(EN_LEADING_SCOPE_CLAUSE_RE, '').trim();

  // Explicit Chinese mid-clause interrogatives & sentence-final particles (`吗`, `呢`, `么`, `否`) even without `？`
  if (/(?:是否|有没有|有无|是不是|存不存在|为什么|为何|怎样|怎么|如何|能否被)/.test(unquoted)) {
    return true;
  }
  if (/能否(?=\s*[^\n。！？]{0,18}(?:证明|说明|支撑|成立|属实|佐证))/.test(unquoted)) {
    return true;
  }
  if (/(?:^|[^\u4e00-\u9fff])(?:什么|哪些|哪个|哪条|哪根|哪儿|哪里)(?!(?:\s*(?:切片|素材)))/.test(unquoted)) {
    if (
      !(
        stage === 'sources' &&
        /^(?:Which|What)\s+slices\b|哪些切片/.test(unquoted)
      )
    ) {
      return true;
    }
  }
  const strippedZhCmd = unquoted
    .replace(ZH_LEADING_SCOPE_OR_SWITCH_PREFIX_RE, '')
    .trim();
  const zhActionHaystack = strippedZhCmd.length >= 2 ? strippedZhCmd : unquoted;

  if (/(?:吗|呢|么|否)\s*[.。!！?？]*$/.test(unquoted)) {
    // Allow polite request modals (`能帮我重命名这个节点吗？`) ONLY when zero factual predicates exist AND explicit non-confirm action or pure confirm-pronoun is present
    const isPoliteActionQuestion =
      POLITE_MODAL_ZH_RE.test(unquoted) &&
      POLITE_ACTION_VERB_ZH_RE.test(zhActionHaystack) &&
      !ZH_FACTUAL_QUESTION_PREDICATE_RE.test(unquoted);
    if (!isPoliteActionQuestion) {
      return true;
    }
  }

  const confirmThatMatch =
    /\b(?:confirm|verify|check|see|determine|know)\s+that\s+(.+)$/i.exec(unquoted);
  const hasFactualThatProposition = Boolean(
    confirmThatMatch?.[1] &&
      !/^(?:[.!?。！？]|$|(?:to|as|into|under|using|with|citing|in)\b)/i.test(
        confirmThatMatch[1].trim(),
      ) &&
      /\b(?:is|are|was|were|has|have|had|holds|lacks|needs|remains|matches|aligns|powers|caused|flickers|triggers|supports|contradicts|exists|runs|operates|exceeds|violates|fails|correlates|explains|shows|proves|indicates|means|conflicts|differs|stopped|dropped|occurs|happens)\b/i.test(
        confirmThatMatch[1],
      ),
  );

  // Passive or deliberative modal question even without `?` (e.g. "Can you confirm this edge can be confirmed", "Can this edge be confirmed", "Should we confirm this edge")
  const hasPassiveOrConditionInquiry =
    /\b(?:confirm|verify|check|see|ask|know|determine|tell\s+(?:me|us))\s+(?:if|whether)\b|\bif\s+there\s+(?:is|are|was|were)\b/i.test(
      unquoted,
    ) ||
    /\b(?:can|could|would|should|may|might)\s+(?:this|that|it|the)\b[\s\S]{0,48}\bbe\s+(?:confirmed|verified|approved|deleted|removed|merged|updated|rewritten|drafted|built)\b/i.test(
      unquoted,
    ) ||
    /^(?:please\s+|kindly\s+)?(?:can|could|would|will|may)\s+you\b[\s\S]{0,60}\bbe\s+(?:confirmed|verified|approved|deleted|removed|merged|updated|rewritten|drafted|built)\b/i.test(
      scopeStrippedEn,
    );

  // English wh-/auxiliary/modal-inversion questions even without `?`
  const matchesEnAuxStart =
    EN_CLAUSE_INITIAL_AUX_INVERSION_RE.test(unquoted) ||
    EN_CLAUSE_INITIAL_AUX_INVERSION_RE.test(scopeStrippedEn);

  if (
    (matchesEnAuxStart &&
      !/^which\s+slices?\b/i.test(unquoted) &&
      !(stage === 'sources' && /^which\s+slices?\b/i.test(unquoted))) ||
    (stage !== 'sources' && /^which\s+slices?\b/i.test(unquoted)) ||
    hasPassiveOrConditionInquiry ||
    hasFactualThatProposition
  ) {
    return true;
  }

  // Punctuated `?` / `？` check (preserving polite modal requests without factual predicates)
  if (/[?？]\s*$/.test(head)) {
    if (
      stage === 'sources' &&
      /^(?:which|what)\s+slices?\b|^哪些切片/i.test(unquoted)
    ) {
      return false;
    }
    if (
      POLITE_MODAL_EN_RE.test(unquoted) &&
      (POLITE_ACTION_VERB_EN_RE.test(unquoted) || hasImperativeDraftVerb(unquoted)) &&
      !EN_FACTUAL_PREDICATE_OR_WH_RE.test(unquoted) &&
      !EN_DIAGNOSTIC_SOURCE_QUERY_RE.test(unquoted)
    ) {
      return false;
    }
    if (
      POLITE_MODAL_ZH_RE.test(unquoted) &&
      POLITE_ACTION_VERB_ZH_RE.test(zhActionHaystack) &&
      !ZH_FACTUAL_QUESTION_PREDICATE_RE.test(unquoted)
    ) {
      return false;
    }
    return true;
  }

  return false;
}

export function classifyTurnWritePolicy(
  prompt: string,
  stage: StageId = 'studio',
  hasExplicitAction = false,
): TurnWritePolicy {
  if (hasExplicitAction) {
    return { readOnly: false, reason: null };
  }
  const trimmed = (prompt || '').trim();
  if (!trimmed) {
    return { readOnly: true, reason: 'empty_prompt' };
  }
  if (hasNegatedDirective(trimmed)) {
    return { readOnly: true, reason: 'negated_directive' };
  }
  if (hasConditionalOrDeferredQualifier(trimmed)) {
    return { readOnly: true, reason: 'conditional_or_deferred' };
  }
  if (isReportExplanationOrReadOnlyInquiry(trimmed)) {
    return { readOnly: true, reason: 'report_explanation' };
  }
  if (isUnpunctuatedOrExplicitQuestion(trimmed, stage)) {
    return { readOnly: true, reason: 'interrogative_or_diagnostic' };
  }
  if (stage === 'synthesis' && !hasExplicitWorkspaceWriteVerb(stripQuotedSpans(trimmed))) {
    return { readOnly: true, reason: 'missing_synthesis_write_verb' };
  }
  return { readOnly: false, reason: null };
}

const EN_SYNTHESIS_VERB_RE =
  /\b(?:write|create|synthesize|synthesise|compose|compile|prepare|produce|generate|rebuild|regenerate|redraft|rewrite|revise|refine|update|edit|polish|build|author|formulate|deliver|issue|summarize|summarise|distill|consolidate)\b/i;

function hasEnglishSynthesisVerb(unquoted: string): boolean {
  return EN_SYNTHESIS_VERB_RE.test(unquoted) || hasImperativeDraftVerb(unquoted);
}

const EN_EXECUTIVE_REPORT_NOUN_RE = new RegExp(
  `\\b(?:executive\\s+(?:[a-z0-9-]+\\s+){0,3}(?:report|brief|memo|summary|assessment|review|dossier|deliverable|${EVAL_WORD})|bid\\s+(?:${EVAL_WORD}|assessment|review|summary|report|brief)|(?:compliance|procurement|tender|status|baseline|field|research|cross-source|synthesis|comprehensive)\\s+(?:report|brief|memo|summary|assessment|review|dossier|deliverable|survey)|deliverables?|whitepaper|research\\s+framework|analytical\\s+framework|design\\s+brief|intervention\\s+brief|action\\s+brief|contradictions?\\s+(?:report|brief|summary)|tensions?\\s*(?:&|and)\\s*blindspots?|tensions?\\s+(?:report|brief|summary)|chronological\\s+timeline|event\\s+timeline|field\\s+memo|synthesis\\s+memo|report|brief|memo|framework|timeline|summary|draft)\\b`,
  'i',
);

const ZH_SYNTHESIS_VERB_NOUN_RE =
  /(?:起草|撰写|合成|编制|编写|生成|重新生成|产出|整理|输出|写一份|出一份|制作|汇总|形成|总结(?:成)?|梳理|重写|改写|精修|修改|更新|润色)[^\n]{0,40}(?:现状调研报告|调研报告|评估报告|评标报告|合规报告|综合交付物|综合报告|交付物|研究框架|分析框架|设计简报|干预简报|简报|矛盾报告|张力报告|事件时间线|时间线|时序梳理|研究备忘录|备忘录|总结报告|汇总报告|工作报告|执行摘要|综述|白皮书|草案|报告)(?!\s{0,2}(?:中|里|内)(?:的)?)/;

const ZH_OV_SYNTHESIS_RE =
  /(?:进行|开展|完成|做一?[份个版次番下])[^\n，,。！？]{0,24}?(?:现状调研报告|调研报告|评估报告|评标报告|综合交付物|综合报告|交付物|研究框架|分析框架|设计简报|简报|矛盾报告|张力报告|时间线|备忘录|综述|报告)(?:的)?\s{0,4}(?:生成|起草|合成|撰写|整理|输出|汇总|总结|梳理|编制|编写|制作)/;

const ZH_BA_SYNTHESIS_RE =
  /(?:把|将|对)[^\n，,。！？]{0,24}(?:现状调研报告|调研报告|评估报告|评标报告|合规报告|综合交付物|综合报告|交付物|研究框架|分析框架|设计简报|干预简报|简报|矛盾报告|张力报告|事件时间线|时间线|研究备忘录|备忘录|总结报告|汇总报告|工作报告|综述|白皮书|草案|报告)[^\n。！？]{0,20}(?:重新生成|重写|改写|精修|修改|更新|润色|合成|起草|生成)/;

export function inferStage04DeliverableKind(prompt: string): DeliverableKind {
  const lower = (prompt || '').toLowerCase();
  if (
    /\bcontradictions?\b|\btensions?\s*(?:&|and)\s*blindspots?\b|\btensions?\s+(?:report|brief|summary|memo)\b|\bconflict\s+(?:report|brief|summary|memo)\b|矛盾(?:报告|简报|备忘录|综述|清单|汇总)|张力(?:报告|简报|备忘录|综述|清单|盲区|[^\n]{0,25}盲区)|冲突(?:报告|简报|备忘录|综述|清单)/i.test(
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
  latestArtifact?: Pick<GeneratedArtifact, 'kind' | 'sections'> | null,
): Stage04SynthesisMatch | null {
  const trimmed = (prompt || '').trim();
  if (!trimmed) {
    return null;
  }
  const head = trimmed.slice(0, 600);
  const unquoted = stripQuotedSpans(head);

  // Strict priority order: negation -> conditional/deferred -> report explanation -> questions
  if (hasNegatedDirective(head)) {
    return null;
  }
  if (hasConditionalOrDeferredQualifier(head)) {
    return null;
  }
  if (isReportExplanationOrReadOnlyInquiry(head)) {
    return null;
  }
  if (isUnpunctuatedOrExplicitQuestion(head, stage)) {
    return null;
  }
  if (
    EN_DIAGNOSTIC_SOURCE_QUERY_RE.test(head) &&
    !ZH_SYNTHESIS_VERB_NOUN_RE.test(head) &&
    !ZH_BA_SYNTHESIS_RE.test(head) &&
    !hasImperativeDraftVerb(unquoted) &&
    !/^(?:please\s+|kindly\s+|now\s+|just\s+|simply\s+)?(?:redraft|write|rewrite|create|synthesize|synthesise|compose|compile|prepare|generate|regenerate|rebuild)\b/i.test(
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

  // Check explicit section-level rewrite commands (after negation/explanation guards!)
  const enSecMatch = head.match(
    /\b(?:rewrite|revise|update|refine|expand|tighten|edit|polish)\s+(?:section|chapter|part)\s+(?:#?(\d{1,3})|"([^"\n]{1,120})")/i,
  );
  const zhSecMatch = head.match(
    /(?:定向)?(?:精修|改写|重写|修改|润色|扩写|更新)[^\n。！？]{0,140}?第\s*([0-9一二三四五六七八九十两]{1,4})\s*[节章段部分]/,
  );

  if (enSecMatch || zhSecMatch) {
    let idx: number | null = null;
    if (enSecMatch?.[1]) {
      const parsed = Number.parseInt(enSecMatch[1], 10);
      if (Number.isFinite(parsed) && parsed >= 1) {
        idx = parsed - 1;
      }
    } else if (enSecMatch?.[2] && latestArtifact) {
      const targetHeading = enSecMatch[2].trim().toLowerCase();
      const foundIdx = latestArtifact.sections.findIndex((s) =>
        s.heading.toLowerCase().includes(targetHeading),
      );
      if (foundIdx >= 0) idx = foundIdx;
    } else if (zhSecMatch?.[1]) {
      const zhMap: Record<string, number> = {
        一: 1,
        二: 2,
        两: 2,
        三: 3,
        四: 4,
        五: 5,
        六: 6,
        七: 7,
        八: 8,
        九: 9,
        十: 10,
      };
      const rawNum = zhSecMatch[1];
      const parsed = zhMap[rawNum] ?? Number.parseInt(rawNum, 10);
      if (Number.isFinite(parsed) && parsed >= 1) {
        idx = parsed - 1;
      }
    }

    return {
      matched: true,
      kind: latestArtifact?.kind ?? inferStage04DeliverableKind(head),
      isSectionRewrite: true,
      inferredSectionIndex: idx,
    };
  }

  const matchesEn =
    hasEnglishSynthesisVerb(unquoted) &&
    EN_EXECUTIVE_REPORT_NOUN_RE.test(head) &&
    !EN_DIAGNOSTIC_SOURCE_QUERY_RE.test(head);

  const matchesZh =
    ZH_SYNTHESIS_VERB_NOUN_RE.test(head) ||
    ZH_OV_SYNTHESIS_RE.test(head) ||
    ZH_BA_SYNTHESIS_RE.test(head);

  // Explicit creation/rewrite verbs are always required (no verb-less noun fallback even on stage='synthesis').
  if (!matchesEn && !matchesZh) {
    return null;
  }

  const isSectionRewrite =
    /\b(?:rewrite|revise|refine|expand|tighten|update|edit|polish)\s+(?:section|chapter|part)\b|(?:定向)?(?:精修|改写|重写)[^\n]{0,80}?第[^\n]{0,8}(?:节|章|部分)/i.test(
      head,
    );

  return {
    matched: true,
    kind: inferStage04DeliverableKind(head),
    isSectionRewrite,
    inferredSectionIndex: null,
  };
}

const EN_FINITE_CLAUSE_VERB_RE =
  /\b(?:is|are|was|were|has|have|had|holds|lacks|needs|remains|matches|aligns|powers|caused|flickers|triggers|supports|contradicts|exists|runs|operates|exceeds|violates)\b/i;

const AUDIT_DIAGNOSTIC_TARGET_RE =
  /\b(?:evidence\s+gaps?|blind\s*spots?|missing\s+(?:sources?|evidence)|coverage|corroborating\s+evidence|under\s+the\s+[^\n.!?]{1,24}\s+lens)\b|证据缺口|盲区|音频支撑|证据支撑|这个问题|这几个问题/i;

const EN_AUDIT_CONFIRM_PROPOSITION_RE =
  /^(?:please\s+|kindly\s+|now\s+|can\s+you\s+|could\s+you\s+|would\s+you\s+)?(?:confirm|verify|check)\s+(?:if|whether)\b/i;

const EN_ADJUDICATION_HEAD_RE =
  /^(?:(?:please|kindly|now|then|also|just|let['\u2019]?s|let\s+us|go\s+ahead\s+and)\s+){0,3}(confirm|adjudicate|adopt|approve|uphold|ratify|accept|promote|solidify|reject|dismiss|overrule|veto|drop)\b\s+(.+)$/i;

const EXPLICIT_GRAPH_NOUN_RE =
  /\b(?:nodes?|entities|entity|items?|edges?|links?|relations?|triples?|hypothes[ei]s|tensions?|conflicts?|leads?|REL-\d+|TR-\d+)\b/i;

const NAMED_TARGET_WITH_EDGE_OR_STATUS_RE =
  /^(?:(?:the|this|that|our|current|pending|unconfirmed|conflicting?|contested|provisional)\s+){0,3}(?:[A-Z][A-Za-z0-9&'_-]{1,36}(?:\s+[A-Z0-9][A-Za-z0-9&'_-]{1,36}){0,3})(?:\s+(?:conflict|tension|hypothesis|pending|dashed|causal|proposed|candidate|grid|node|edge|link|relation|lead)){0,3}(?:\s+(?:edge|link|relation|hypothesis|tension|conflict|lead))?(?:\s+(?:between|from)\s+[^\n.!?]{1,48})?(?:\s+(?:as|to|into)\s+(?:observed|confirmed|verified|fact|solid|rejected|dismissed|tension|hypothesis))?(?:\s+(?:using|with|via|citing|based\s+on)\s+[^\n.!?]{1,40})?\s*[.!]?$/;

const ZH_ADJUDICATION_RE =
  /^(?:请(?:你|您)?|现在|直接|先)?\s*(?:确认|裁决|采纳|核准|批准|驳回|否决|采信|升格)(?:(?:并|、|且|以及|后)?\s*(?:确认|裁决|采纳|核准|批准|驳回|否决|采信|升格))?(?:\s*一下)?(?!\s*(?:是否|有没有|有无|是不是|存不存在))\s*(?:(?:这[条根段个]|那[条根段个]|该|此|当前|上述)(?:的)?\s*)?(?:[A-Za-z0-9\u4e00-\u9fff·_-]{1,36}(?:\s*(?:与|和|->|-|—)\s*[A-Za-z0-9\u4e00-\u9fff·_-]{1,36})?\s*(?:之间的?)?)?(?:待核边|冲突边|假设边|张力边|矛盾边|虚线|实线|边|连线|关系|三元组|假设|张力|冲突|线索|REL-\d+|TR-\d+)(?:\s*(?:(?:为|成)\s*)?(?:已核实|已确认|已验证)(?:(?:的)?\s*(?:实线|事实|观察事实|状态))?|\s*(?:为|成)\s*(?:实线|事实|观察事实|张力|假设|驳回))?(?:\s*[（(]?(?:基于|引用|根据|结合|在)[^\n。！？吗呢么?？]{1,32}[）)]?)?\s*[.。!！]*$/i;

const ZH_BA_ADJUDICATION_RE =
  /^(?:请(?:你|您)?\s*)?(?:把|将)\s*[^\n，,。！？]{1,48}?(?:待核边|冲突边|假设边|张力边|矛盾边|虚线|实线|边|连线|关系|假设|张力|冲突|线索|REL-\d+|TR-\d+)\s*(?:确认|裁决|采纳|核准|驳回|否决|升格|标为|标记为|设为|改为|转为)(?:(?:(?:为|成)\s*)?(?:已核实|已确认|已验证|实线|事实|观察事实|张力|假设|驳回)(?:(?:的)?\s*(?:实线|事实|观察事实|状态))?)?(?:一下)?\s*[.。!！]*$/i;

const ZH_MARK_STATUS_ADJUDICATION_RE =
  /^(?:请(?:你|您)?\s*)?(?:(?:这[条根段个]|那[条根段个]|该|此|当前|选中|所选)(?:的)?\s*(?:(?:待核|待考|冲突|矛盾|假设|张力|虚线|实线)(?:的)?\s*)?(?:边|连线|关系|三元组|假设|张力|冲突|线索|REL-\d+|TR-\d+)\s*)?(?:标为|标记为|设为|改为|转为|确认为|采信为|升格为)\s*(?:已核实|已确认|已验证|实线|事实|观察事实)(?:(?:的)?\s*(?:实线|事实|观察事实|状态))?(?:一下)?\s*[.。!！]*$/i;

export function detectStage03GovernanceAdjudicationIntent(
  prompt: string,
  stage: StageId = 'studio',
): boolean {
  const trimmed = (prompt || '').trim();
  if (!trimmed) {
    return false;
  }
  const head = trimmed.slice(0, 600);

  if (
    hasNegatedDirective(head) ||
    hasConditionalOrDeferredQualifier(head) ||
    isReportExplanationOrReadOnlyInquiry(head) ||
    isUnpunctuatedOrExplicitQuestion(head, stage)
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
    if (
      !rest ||
      EN_FINITE_CLAUSE_VERB_RE.test(rest) ||
      hasConditionalOrDeferredQualifier(rest) ||
      /\b(?:only\s+(?:after|when|if|once)|once|unless|until|before|whether|if)\b/i.test(rest)
    ) {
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
    if (
      ZH_ADJUDICATION_RE.test(head) ||
      ZH_BA_ADJUDICATION_RE.test(head) ||
      ZH_MARK_STATUS_ADJUDICATION_RE.test(head)
    ) {
      return true;
    }
  }

  return false;
}

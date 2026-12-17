export type StageId = 'sources' | 'ontology' | 'studio' | 'synthesis';
export type SourcesSubPage = 'curation' | 'document' | 'audio' | 'image' | 'video';
export type SourcesSubPageId = SourcesSubPage;
export type SourceModality = 'document' | 'audio' | 'image' | 'video';
export type VerificationStatus = 'verified' | 'suggested' | 'rejected';
export type TrustTier = 'routine' | 'high_stakes';
export type EdgeNature = 'observed' | 'hypothesis' | 'tension';
export type EpistemicEdgeNature = EdgeNature | 'confirmed';
export type GraphCanvasFilter =
  | { kind: 'edgeNature'; nature: 'observed' | 'hypothesis' }
  | { kind: 'modality'; modality: SourceModality }
  | { kind: 'entityType'; entityTypeId: string }
  | null;
export type ArtifactKind = 'framework' | 'design' | 'contradictions' | 'timeline' | 'custom';
export type DeliverableKind = ArtifactKind;
export type DeliverableArtifactKind = ArtifactKind;
export type ExtendedArtifactKind = ArtifactKind;
export type OntologyLensId = 'balanced' | 'safety' | 'audit' | 'custom';
export type SliceFocusThemeId = 'all' | 'contradiction' | 'mobility' | 'hardware';
export type SliceMethod = 'text_span' | 'audio_window' | 'image_region' | 'video_clip';
export type SourceAnchorKind =
  | 'paragraph'
  | 'heading'
  | 'table'
  | 'formula'
  | 'footnote'
  | 'figure'
  | 'speaker_turn'
  | 'audio_segment'
  | 'audio_event'
  | 'image_region'
  | 'video_keyframe'
  | 'raw_text';

export type SliceContentCategory =
  | 'text'
  | 'image'
  | 'table'
  | 'formula'
  | 'audio'
  | 'video';

export const SLICE_CONTENT_CATEGORY_ORDER: ReadonlyArray<SliceContentCategory> = [
  'text',
  'image',
  'table',
  'formula',
  'audio',
  'video',
];

export const SLICE_CONTENT_CATEGORY_LABELS_ZH: Record<SliceContentCategory, string> = {
  text: '文字',
  image: '图片',
  table: '表格',
  formula: '公式',
  audio: '音频',
  video: '视频',
};

export interface StageMeta {
  id: StageId;
  step: string;
  label: string;
  tagline: string;
}

export const STAGES: ReadonlyArray<StageMeta> = [
  {
    id: 'sources',
    step: '01',
    label: '线索整理',
    tagline: '审阅多模态研究资料并筛选高价值研究摘录',
  },
  {
    id: 'ontology',
    step: '02',
    label: '本体框架',
    tagline: '构建或切换分析透镜，定义实体与关系结构',
  },
  {
    id: 'studio',
    step: '03',
    label: '知识图谱',
    tagline: '基于证据溯源探索实体关系网络与核心张力',
  },
  {
    id: 'synthesis',
    step: '04',
    label: '综合成果',
    tagline: '撰写可逐句溯源的跨资料综合研究报告与研究框架',
  },
];

/**
 * Backward-compatible stage & Stage-04 synthesis preview normalizer for legacy 3-stage
 * archives, exported 6-paper JSON snapshots, and historical subview fields.
 */
export function resolveLegacySynthesisViewState(
  rawStage: unknown,
  uiState?: Record<string, unknown> | object | null,
): { stage: StageId; graphPreviewOpen: boolean } {
  const token =
    typeof rawStage === 'string' ? rawStage.trim().toLowerCase() : '';

  if (
    token === 'sources' ||
    token === 'curate' ||
    token === 'curation' ||
    token === '01'
  ) {
    return { stage: 'sources', graphPreviewOpen: false };
  }
  if (token === 'ontology' || token === 'lenses' || token === '02') {
    return { stage: 'ontology', graphPreviewOpen: false };
  }
  if (
    token === 'synthesis' ||
    token === 'report' ||
    token === 'deliverables' ||
    token === 'deliverable' ||
    token === 'artifacts' ||
    token === 'artifact' ||
    token === '04' ||
    token === 'studio:report' ||
    token === 'studio/report'
  ) {
    return { stage: 'synthesis', graphPreviewOpen: false };
  }
  if (
    token === 'studio:split' ||
    token === 'studio/split' ||
    token === 'split'
  ) {
    return { stage: 'synthesis', graphPreviewOpen: true };
  }
  if (
    token === 'studio' ||
    token === 'graph' ||
    token === 'kg' ||
    token === '03'
  ) {
    const rec =
      uiState && typeof uiState === 'object'
        ? (uiState as Record<string, unknown>)
        : null;
    const legacySubviewRaw =
      rec?.stage03ViewMode ??
      rec?.studioViewMode ??
      rec?.viewMode ??
      rec?.studioSubView;
    const legacySubview =
      typeof legacySubviewRaw === 'string'
        ? legacySubviewRaw.trim().toLowerCase()
        : '';
    if (legacySubview === 'report') {
      return { stage: 'synthesis', graphPreviewOpen: false };
    }
    if (legacySubview === 'split') {
      return { stage: 'synthesis', graphPreviewOpen: true };
    }
    return { stage: 'studio', graphPreviewOpen: false };
  }
  return { stage: 'sources', graphPreviewOpen: false };
}

export function normalizeWorkspaceStage(
  rawStage: unknown,
  uiState?: Record<string, unknown> | object | null,
): StageId {
  return resolveLegacySynthesisViewState(rawStage, uiState).stage;
}

export const CASE_DOSSIER_TITLE = '案例 #04 · 东巷夜间出行与照明审计';
export const CASE_04_PROJECT_ID = 'case-04-east-alley';

export const SLICE_FOCUS_THEMES: ReadonlyArray<{
  id: SliceFocusThemeId;
  label: string;
  description: string;
}> = [
  { id: 'all', label: '全部', description: '全部研究摘录' },
  {
    id: 'contradiction',
    label: '报修与熄灯矛盾',
    description: '对比 6 月 12 日工单 #WO-612 日间结单记录与 6 月 16–18 日夜间仍未亮的实地证据',
  },
  {
    id: 'mobility',
    label: '夜间绕行轨迹',
    description: '记录 21:00 后行人避开东巷并绕行至南街商业路段的动线与感知证据',
  },
  {
    id: 'hardware',
    label: '继电器与硬件状态',
    description: '聚焦 #07 号路灯与 R-04 壁挂继电箱的供电、光控切换与异响诊断证据',
  },
];

export interface ProjectThemeItem {
  id: string;
  slug: string;
  label: string;
  takeaway: string;
  description: string;
  origin: 'seed' | 'agent' | 'user';
}

export const CASE_04_THEMES: ReadonlyArray<ProjectThemeItem> = [
  {
    id: 'theme-contradiction',
    slug: 'contradiction',
    label: '报修与熄灯矛盾',
    takeaway: '工单 #WO-612 记录 6 月 12 日已修复结单；6 月 16–18 日现场实测仍持续漆黑。',
    description: '对比 6 月 12 日工单 #WO-612 日间结单记录与 6 月 16–18 日夜间仍未亮的实地证据',
    origin: 'seed',
  },
  {
    id: 'theme-mobility',
    slug: 'mobility',
    label: '夜间绕行轨迹',
    takeaway: '居民在 21:00 后主动避开东巷路口，人流明显外溢至南街商铺溢光段。',
    description: '记录 21:00 后行人避开东巷并绕行至南街商业路段的动线与感知证据',
    origin: 'seed',
  },
  {
    id: 'theme-hardware',
    slug: 'hardware',
    label: '继电器与硬件状态',
    takeaway: 'R-04 光控继电器仅间歇咔嗒作响却未吸合；日间维修未执行夜间通电复检。',
    description: '聚焦 #07 号路灯与 R-04 壁挂继电箱的供电、光控切换与异响诊断证据',
    origin: 'seed',
  },
];

export interface ProjectLensItem {
  id: string;
  slug?: string;
  name: string;
  shortLabel: string;
  tagline: string;
  description: string;
  origin: 'seed' | 'agent' | 'user';
  entityTypes: OntologyEntityType[];
  relationTypes: OntologyRelationType[];
}
export type OntologyLensConfig = ProjectLensItem;

export interface CanonicalNodeRecord {
  id: string;
  canonicalName: string;
  aliases?: string[];
  primaryTypeId: string;
  description?: string;
  layoutX: number;
  layoutY: number;
}
export type CanonicalNodeMeta = CanonicalNodeRecord;

export interface ModalityCurationMeta {
  modality: SourceModality;
  label: string;
  pluralLabel: string;
  pageTitle: string;
  subPageTitle: string;
  slicingStrategy: string;
  unitNoun: string;
  formatBadge: string;
}

export const MODALITY_CURATION_META: Record<SourceModality, ModalityCurationMeta> = {
  document: {
    modality: 'document',
    label: '文档',
    pluralLabel: '文档',
    pageTitle: '文档资料',
    subPageTitle: '文档资料（PDF · TXT）',
    slicingStrategy: '按条款与段落边界提取，保留页码、脚注、工单编号与发言人锚点',
    unitNoun: '文本片段',
    formatBadge: 'PDF / TXT',
  },
  audio: {
    modality: 'audio',
    label: '音频',
    pluralLabel: '音频',
    pageTitle: '音频资料',
    subPageTitle: '音频资料（MP3 · WAV）',
    slicingStrategy: '按时间窗与声学事件提取，保留起止秒数、波形定位与现场环境音标注',
    unitNoun: '音频片段',
    formatBadge: 'MP3 / WAV',
  },
  image: {
    modality: 'image',
    label: '照片',
    pluralLabel: '照片',
    pageTitle: '照片资料',
    subPageTitle: '照片资料（JPG · PNG）',
    slicingStrategy: '按空间目标区域框选提取，保留边界框坐标与现场视觉细节说明',
    unitNoun: '图像区域',
    formatBadge: 'JPG / PNG',
  },
  video: {
    modality: 'video',
    label: '视频',
    pluralLabel: '视频',
    pageTitle: '视频资料',
    subPageTitle: '视频资料（MP4 · MOV）',
    slicingStrategy: '按关键帧与行为窗口提取，联合定位画面构图、时空轨迹与同期人声',
    unitNoun: '视频片段',
    formatBadge: 'MP4 / MOV',
  },
};

export interface SourceSegment {
  id: string;
  locator: string;
  speaker?: string;
  startTimeSec?: number;
  endTimeSec?: number;
  text: string;
}
export type TextSegment = SourceSegment;

export interface ImageRegion {
  id: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  caption: string;
}

export interface VideoKeyframe {
  id: string;
  timestampSec: number;
  locator: string;
  scene: string;
  caption: string;
}

export interface ProjectSource {
  id: string;
  title: string;
  /** Optional label supplied by the sample project's display projection. */
  shortTitle?: string;
  filename: string;
  modality: SourceModality;
  included: boolean;
  meta: string;
  summary: string;
  dateRecorded: string;
  durationSec?: number;
  waveform?: number[];
  imageUrl?: string | null;
  mediaUrl?: string | null;
  blobKey?: string | null;
  hasBlob?: boolean;
  missingOriginalBlob?: boolean;
  mimeType?: string | null;
  sizeBytes?: number | null;
  ingestStatus?: 'processing' | 'ready' | 'failed';
  ingestError?: string | null;
  segments?: SourceSegment[];
  regions?: ImageRegion[];
  keyframes?: VideoKeyframe[];
}

export interface SliceField {
  label: string;
  value: string;
}

export interface DataSlice {
  id: string;
  sourceId: string;
  anchorId: string;
  method: string;
  locator: string;
  headline: string;
  summary: string;
  fields: SliceField[];
  signals: string[];
  themes: Array<string>;
  boundary: string;
  rawQuote?: string;
  highlightSpan?: string;
  audioRangeSec?: [number, number];
  videoRangeSec?: [number, number];
  regionId?: string;
  keyframeId?: string;
  focused: boolean;
  anchorKind?: SourceAnchorKind;
  pageNo?: number;
  bbox?: { x: number; y: number; w: number; h: number } | null;
  structuredPayload?: Record<string, unknown> | null;
}

export function getSliceContentCategory(
  slice: Pick<
    DataSlice,
    | 'anchorKind'
    | 'structuredPayload'
    | 'audioRangeSec'
    | 'videoRangeSec'
    | 'regionId'
    | 'keyframeId'
  > & { modality?: SourceModality },
  source?: Pick<ProjectSource, 'modality'> | null,
): SliceContentCategory {
  const effModality = source?.modality ?? slice.modality;
  if (
    slice.anchorKind === 'table' ||
    (typeof slice.structuredPayload?.markdownTable === 'string' &&
      slice.structuredPayload.markdownTable.trim().length > 0)
  ) {
    return 'table';
  }
  if (
    slice.anchorKind === 'formula' ||
    (typeof slice.structuredPayload?.latex === 'string' &&
      slice.structuredPayload.latex.trim().length > 0)
  ) {
    return 'formula';
  }
  if (
    slice.anchorKind === 'figure' ||
    slice.anchorKind === 'image_region' ||
    Boolean(slice.regionId) ||
    (typeof slice.structuredPayload?.figureCaption === 'string' &&
      slice.structuredPayload.figureCaption.trim().length > 0) ||
    effModality === 'image'
  ) {
    return 'image';
  }
  if (
    slice.anchorKind === 'audio_segment' ||
    slice.anchorKind === 'audio_event' ||
    Boolean(slice.audioRangeSec) ||
    effModality === 'audio'
  ) {
    return 'audio';
  }
  if (
    slice.anchorKind === 'video_keyframe' ||
    Boolean(slice.keyframeId) ||
    Boolean(slice.videoRangeSec) ||
    effModality === 'video'
  ) {
    return 'video';
  }
  return 'text';
}

export type EntityColorKey =
  | 'teal'
  | 'lapis'
  | 'amber'
  | 'crimson'
  | 'forest'
  | 'plum';

export interface OntologyEntityType {
  id: string;
  name: string;
  color: EntityColorKey;
  description: string;
  examples: string;
  origin: 'agent' | 'user';
}

export interface OntologyRelationType {
  id: string;
  name: string;
  label: string;
  fromTypeId: string;
  toTypeId: string;
  description: string;
  isSymmetric?: boolean;
  origin: 'agent' | 'user';
}

export interface EntityMention {
  id: string;
  canonicalNodeId: string;
  canonicalName: string;
  entityTypeId: string;
  sourceId: string;
  sliceId?: string;
  anchorId?: string;
  segmentId?: string;
  regionId?: string;
  locator: string;
  excerpt: string;
  confidence: number;
  rationale: string;
  status: VerificationStatus;
}

export interface RelationTriple {
  id: string;
  relationTypeId: string;
  fromNodeId: string;
  toNodeId: string;
  sourceIds: string[];
  sliceIds: string[];
  evidenceNote: string;
  confidence: number;
  status: VerificationStatus;
  trustTier: TrustTier;
  edgeNature?: EdgeNature;
  judgmentReason?: string;
}

export interface ArtifactSection {
  heading: string;
  takeaway: string;
  body: string;
  citedNodeIds: string[];
  citedEdgeIds: string[];
}

export interface EvidenceGapAction {
  id: string;
  label: string;
  detail: string;
  actionType: 'ingest_preset' | 'review_lead' | 'open_add_source';
  payload: string;
}

export interface GeneratedArtifact {
  id?: string;
  versionNo?: number;
  parentArtifactId?: string | null;
  markdownContent?: string;
  createdAt?: string;
  kind: ArtifactKind;
  customPrompt?: string;
  title: string;
  subtitle: string;
  generatedAtVersion: number;
  groundedNodeCount: number;
  groundedEdgeCount: number;
  sections: ArtifactSection[];
  evidenceGaps: EvidenceGapAction[];
}

export interface AgentActionChip {
  id: string;
  label: string;
  actionType:
    | 'goto_stage'
    | 'focus_theme'
    | 'apply_lens'
    | 'inspect_slice'
    | 'inspect_source'
    | 'approve_lead'
    | 'generate_artifact'
    | 'open_add_source'
    | 'open_model_setup'
    | 'induce_lenses';
  payload: string;
}

export interface PageUpdateNotice {
  stage: StageId;
  summary: string;
}

export interface AgentMessage {
  id: string;
  role: 'user' | 'agent';
  timestamp: string;
  stage?: StageId;
  text: string;
  actions?: AgentActionChip[];
  pageUpdate?: PageUpdateNotice;
  artifactId?: string | null;
  artifact?: GeneratedArtifact;
  artifactMarkdown?: string | null;
  modelSetupCard?: boolean;
  modelSetupSlotHint?: 'fast_extract' | 'deep_reasoning' | 'embedding' | 'multimodal';
}

export const MODALITY_READABLE: Record<SourceModality, string> = {
  document: '文档',
  audio: '音频',
  image: '照片',
  video: '视频',
};

export function shortSourceName(sourceId: string, fallbackTitle?: string): string {
  if (fallbackTitle) {
    return fallbackTitle.length > 26 ? `${fallbackTitle.slice(0, 25)}…` : fallbackTitle;
  }
  return sourceId;
}

export function formatShortSourceName(titleOrId: string, fallbackTitle?: string): string {
  const raw = (fallbackTitle || titleOrId || '').trim();
  return raw.length > 20 ? `${raw.slice(0, 19)}…` : raw;
}

export function formatSliceSpot(
  sliceOrLocator: DataSlice | string,
  sourceOrModality?: ProjectSource | SourceModality,
): string {
  const locator =
    typeof sliceOrLocator === 'string' ? sliceOrLocator : sliceOrLocator.locator;
  const modality: SourceModality =
    typeof sourceOrModality === 'string'
      ? sourceOrModality
      : sourceOrModality?.modality ?? 'document';

  let spot: string;
  const pageMatch = /^(?:Page\s+|第\s*)(\d+)(?:\s*页)?/i.exec(locator);
  if (pageMatch) {
    spot = `第 ${pageMatch[1]} 页`;
  } else {
    const boxMatch = /^(?:Box|区域)\s*#?(\d+)/i.exec(locator);
    if (boxMatch) {
      spot = `区域 #${boxMatch[1]}`;
    } else {
      const timeMatch = /(\d{2}:\d{2}(?:\s*[–-]\s*\d{2}:\d{2})?)/.exec(locator);
      if (timeMatch) {
        spot = timeMatch[1];
      } else if (modality === 'document') {
        spot = locator.split('·')[0].trim();
      } else {
        spot = locator.length > 18 ? `${locator.slice(0, 17)}…` : locator;
      }
    }
  }

  if (sourceOrModality && typeof sourceOrModality !== 'string') {
    const shortSrc = shortSourceName(
      sourceOrModality.id,
      sourceOrModality.shortTitle ?? sourceOrModality.title,
    );
    return `${shortSrc} · ${spot}`;
  }
  return spot;
}

export interface EntityColorStyle {
  label: string;
  chip: string;
  dot: string;
  fill: string;
  stroke: string;
  strokeHex: string;
  text: string;
}

export const ENTITY_COLOR_STYLES: Record<EntityColorKey, EntityColorStyle> = {
  teal: {
    label: '设备与设施',
    chip: 'bg-[#F4F5F7] text-[#154A45] border-[#E8EAEE]',
    dot: 'bg-[#1F6A64]',
    fill: '#E9F3F2',
    stroke: '#1F6A64',
    strokeHex: '#1F6A64',
    text: '#154A45',
  },
  lapis: {
    label: '人物与群体',
    chip: 'bg-[#EAF2FE] text-[#1258DC] border-[#E8EAEE]',
    dot: 'bg-[#1258DC]',
    fill: '#EAF2FE',
    stroke: '#1258DC',
    strokeHex: '#1258DC',
    text: '#1258DC',
  },
  amber: {
    label: '异常与风险',
    chip: 'bg-[#F4F5F7] text-[#9A5B02] border-[#E8EAEE]',
    dot: 'bg-[#C27803]',
    fill: '#F4F5F7',
    stroke: '#C27803',
    strokeHex: '#C27803',
    text: '#9A5B02',
  },
  crimson: {
    label: '冲突与张力',
    chip: 'bg-[#F4F5F7] text-[#7D2E18] border-[#E8EAEE]',
    dot: 'bg-[#B0482B]',
    fill: '#FAEDE8',
    stroke: '#B0482B',
    strokeHex: '#B0482B',
    text: '#7D2E18',
  },
  forest: {
    label: '空间与路段',
    chip: 'bg-[#F4F5F7] text-[#314A20] border-[#E8EAEE]',
    dot: 'bg-[#4B6935]',
    fill: '#ECF3E7',
    stroke: '#4B6935',
    strokeHex: '#4B6935',
    text: '#314A20',
  },
  plum: {
    label: '制度与台账',
    chip: 'bg-[#F4F5F7] text-[#73212E] border-[#E8EAEE]',
    dot: 'bg-[#A63446]',
    fill: '#F9ECEF',
    stroke: '#A63446',
    strokeHex: '#A63446',
    text: '#73212E',
  },
};

export const ENTITY_PALETTE = ENTITY_COLOR_STYLES;

export const INITIAL_SOURCES: ProjectSource[] = [
  {
    id: 'SRC-01',
    title: '市政照明维修日志 PDF',
    filename: 'Municipal_Lighting_Audit_Jun.pdf',
    modality: 'document',
    included: true,
    hasBlob: false,
    missingOriginalBlob: false,
    meta: 'PDF · 4 页 · 6 月 12 日',
    summary: '工单 #WO-612 记录 6 月 12 日 14:20 更换 #07 号路灯驱动电源后结单，但脚注注明未在日落后开展通电复检。',
    dateRecorded: '2026-06-12',
    segments: [
      {
        id: 'SEG-01',
        locator: '第 2 页 · 工单 #WO-612',
        text: '工单 #WO-612（6 月 12 日 14:20 已结单）：维修班组更换了东巷路口 #07 号路灯内部驱动电源，日间测试台通电导通正常。',
      },
      {
        id: 'SEG-02',
        locator: '第 2 页 · 脚注 B',
        text: '光控切换装置（R-04 壁挂继电箱）当日处于日间巡检窗口，未执行夜间负载吸合复测。',
      },
    ],
  },
  {
    id: 'SRC-02',
    title: '居民林女士夜间出行访谈记录',
    filename: 'Resident_Lin_Night_Interview.txt',
    modality: 'document',
    included: true,
    hasBlob: false,
    missingOriginalBlob: false,
    meta: 'TXT · 访谈转录 · 6 月 16 日',
    summary: '居民林女士反映，尽管市政记录显示已维修，但 21:00 后东巷路口依然漆黑，迫使行人普遍绕行至南街商业路段。',
    dateRecorded: '2026-06-16',
    segments: [
      {
        id: 'SEG-03',
        locator: '00:18 · 访谈记录',
        speaker: '居民林女士',
        text: '他们说上周四就把 #07 号路灯修好了，但只要一过晚上九点，东巷路口还是伸手不见五指。',
      },
      {
        id: 'SEG-04',
        locator: '01:04 · 访谈记录',
        speaker: '居民林女士',
        text: '我下晚班回家都不敢再走东巷了，现在大家都绕道南街，那边沿街商铺的灯光至少能照亮人行道。',
      },
    ],
  },
  {
    id: 'SRC-03',
    title: '东巷夜间巡检录音',
    filename: 'Field_Patrol_East_Alley_2215.mp3',
    modality: 'audio',
    included: true,
    hasBlob: false,
    missingOriginalBlob: false,
    meta: 'MP3 · 00:46 · 6 月 18 日 22:15',
    summary: '现场巡检录音确认 22:15 时 #07 号路灯仍未点亮，并清晰录下 R-04 壁挂继电箱每隔 10 秒发出一次未能吸合的咔嗒异响。',
    dateRecorded: '2026-06-18',
    durationSec: 46,
    waveform: [
      18, 26, 22, 30, 48, 62, 54, 41, 35, 58, 72, 66, 44, 30, 28, 78, 86, 42, 34, 80,
      88, 40, 32, 76, 84, 52, 46, 60, 68, 55, 42, 36, 48, 58, 50, 38, 28, 22, 19, 16,
    ],
    segments: [
      {
        id: 'SEG-05',
        locator: '00:02–00:14',
        speaker: '田野研究员',
        startTimeSec: 2,
        endTimeSec: 14,
        text: '现在是 6 月 18 日 22:15，位于东巷路口。工单 #WO-612 显示六天前已修复，但 #07 号路灯此刻依然完全熄灭。',
      },
      {
        id: 'SEG-06',
        locator: '00:15–00:29',
        speaker: '田野研究员',
        startTimeSec: 15,
        endTimeSec: 29,
        text: '靠近墙侧 R-04 壁挂继电箱能听到规律的咔嗒声——大约每十秒一次，听起来光控触点反复尝试吸合但始终失败。',
      },
      {
        id: 'SEG-07',
        locator: '00:31–00:44',
        speaker: '田野研究员',
        startTimeSec: 31,
        endTimeSec: 44,
        text: '两名推着婴儿车的居民在东巷拐角停下后直接折返，改道走向灯光更亮的南街。',
      },
    ],
  },
  {
    id: 'SRC-04',
    title: '东巷路口夜间实拍照片',
    filename: 'East_Alley_Night_Photo_Jun18.jpg',
    modality: 'image',
    included: true,
    hasBlob: false,
    missingOriginalBlob: false,
    meta: 'JPG · 22:17 · 6 月 18 日',
    summary: '广角夜间实拍清晰呈现 #07 号路灯灯头熄灭、R-04 继电箱位置，以及东巷暗区与南街商铺溢光带之间的强烈照度反差。',
    dateRecorded: '2026-06-18',
    regions: [
      {
        id: 'REG-01',
        label: '区域 #1 · 熄灭的 #07 号路灯灯头',
        x: 16,
        y: 12,
        w: 24,
        h: 22,
        caption: '6 月 18 日 22:17 实测 #07 号路灯完全无光输出（地面照度 1.8 lux）。',
      },
      {
        id: 'REG-02',
        label: '区域 #2 · R-04 壁挂继电箱',
        x: 54,
        y: 42,
        w: 18,
        h: 22,
        caption: '位于东巷砖墙转角的 R-04 继电箱，箱体上方带有橙色状态指示灯。',
      },
      {
        id: 'REG-03',
        label: '区域 #3 · 南街商铺溢光走廊',
        x: 74,
        y: 36,
        w: 22,
        h: 34,
        caption: '南街便利店与商铺溢光形成明亮通行带，持续吸引夜间行人改道绕行。',
      },
    ],
  },
  {
    id: 'SRC-05',
    title: '东巷黄昏夜间走查视频',
    filename: 'East_Alley_Dusk_Walk_2130.mp4',
    modality: 'video',
    included: true,
    hasBlob: false,
    missingOriginalBlob: false,
    meta: 'MP4 · 00:38 · 6 月 18 日 21:30',
    summary: '手持夜间走查视频动态记录了 #07 号路灯持续漆黑的状态，以及三名行人在东巷暗角驻足折返并改道南街的完整行为过程。',
    dateRecorded: '2026-06-18',
    durationSec: 38,
    keyframes: [
      {
        id: 'KF-01',
        timestampSec: 6,
        locator: '00:06 · 画面帧 A',
        scene: 'alley_dark_approach',
        caption: '镜头推进至东巷路口：#07 号路灯保持熄灭，人行道实测照度骤降至 2 lux 以下。',
      },
      {
        id: 'KF-02',
        timestampSec: 19,
        locator: '00:19 · 画面帧 B',
        scene: 'alley_pedestrian_turnback',
        caption: '三名行人先后在东巷暗区边缘停步观望，随即转身避开熄灯路段。',
      },
      {
        id: 'KF-03',
        timestampSec: 31,
        locator: '00:31 · 画面帧 C',
        scene: 'south_street_bright',
        caption: '镜头右摇至南街：沿街商铺溢光照亮整条人行道，三名折返行人汇入南街人流。',
      },
    ],
    segments: [
      {
        id: 'SEG-V1',
        locator: '00:04–00:16',
        speaker: '研究员现场口述',
        startTimeSec: 4,
        endTimeSec: 16,
        text: '21:30 走入东巷路口，#07 号路灯头顶全黑，路面几乎无法辨认台阶边缘。',
      },
      {
        id: 'SEG-V2',
        locator: '00:17–00:35',
        speaker: '研究员现场口述',
        startTimeSec: 17,
        endTimeSec: 35,
        text: '三名通勤居民刚走到盲区边界便立刻回头，集体拐向光线充足的南街商业路段。',
      },
    ],
  },
];

export interface StagedPresetSource {
  presetId: string;
  badge: string;
  source: ProjectSource;
  slices: DataSlice[];
  mentions: EntityMention[];
  relations: RelationTriple[];
}

export const STAGED_PRESET_SOURCES: StagedPresetSource[] = [
  {
    presetId: 'PRESET-IMG-RELAY',
    badge: '硬件核验',
    source: {
      id: 'SRC-06',
      title: 'R-04 继电箱内部日间巡检照片',
      filename: 'R04_Cabinet_Interior_Jun19.jpg',
      modality: 'image',
      included: true,
      hasBlob: false,
      missingOriginalBlob: false,
      meta: 'JPG · 10:05 · 6 月 19 日',
      summary: '开箱巡检照片确认 R-04 壁挂继电箱内 3 号光控接触器触点严重氧化烧蚀，直接阻断了向 #07 号路灯的夜间供电。',
      dateRecorded: '2026-06-19',
      regions: [
        {
          id: 'REG-04',
          label: '区域 #1 · R-04 内 3 号光控接触器氧化烧蚀',
          x: 24,
          y: 26,
          w: 30,
          h: 32,
          caption: 'R-04 箱内 3 号光敏继电接触器铜触点发黑氧化，仅作响无法完成夜间吸合。',
        },
        {
          id: 'REG-05',
          label: '区域 #2 · 通往 #07 号路灯的 4 号支路端子排',
          x: 60,
          y: 44,
          w: 24,
          h: 26,
          caption: '支路标签清晰标明该回路直供东巷 #07 号路灯。',
        },
      ],
    },
    slices: [
      {
        id: 'SLC-12',
        sourceId: 'SRC-06',
        anchorId: 'REG-04',
        method: 'image_region',
        locator: '区域 #1 · R-04 接触器特写',
        headline: 'R-04 箱内光控接触器严重氧化，无法在黄昏后吸合',
        summary: '6 月 19 日开箱特写拍到 3 号光控接触器触点发黑腐蚀，与夜间巡检录音中的 0.1 Hz 咔嗒异响相互印证。',
        fields: [
          { label: '故障部件', value: 'R-04 内 3 号光控接触器' },
          { label: '肉眼表征', value: '铜触点严重氧化烧蚀' },
        ],
        signals: ['R-04 继电箱', '修后夜间未亮'],
        themes: ['hardware', 'contradiction'],
        boundary: '照片呈现明显物理腐蚀，但未直接展示上游配电箱总负载参数。',
        rawQuote: 'R-04 箱内 3 号光敏继电接触器铜触点发黑氧化，仅作响无法完成夜间吸合。',
        regionId: 'REG-04',
        focused: true,
      },
      {
        id: 'SLC-13',
        sourceId: 'SRC-06',
        anchorId: 'REG-05',
        method: 'image_region',
        locator: '区域 #2 · 4 号支路端子排',
        headline: 'R-04 继电箱 4 号支路直供东巷 #07 号路灯',
        summary: '继电箱内部端子铭牌明确标注 4 号回路直接连接东巷路口 #07 号路灯，坐实硬件上下游拓扑。',
        fields: [
          { label: '供电回路', value: '4 号支路 → #07 号路灯' },
          { label: '核验日期', value: '6 月 19 日 10:05' },
        ],
        signals: ['R-04 继电箱', '#07 号路灯'],
        themes: ['hardware'],
        boundary: '仅确认 R-04 至 #07 号路灯的物理接线关系。',
        rawQuote: '支路标签清晰标明该回路直供东巷 #07 号路灯。',
        regionId: 'REG-05',
        focused: true,
      },
    ],
    mentions: [
      {
        id: 'M-15',
        canonicalNodeId: 'node-relay-r04',
        canonicalName: 'R-04 壁挂继电箱',
        entityTypeId: 'ET-ASSET',
        sourceId: 'SRC-06',
        sliceId: 'SLC-12',
        regionId: 'REG-04',
        locator: '区域 #1 · R-04 接触器特写',
        excerpt: '3 号光敏继电接触器铜触点发黑氧化，仅作响无法完成夜间吸合。',
        confidence: 0.96,
        rationale: '日间开箱巡检照片直接呈现硬件腐蚀证据。',
        status: 'verified',
      },
      {
        id: 'M-16',
        canonicalNodeId: 'node-lamp-07',
        canonicalName: '#07 号路灯',
        entityTypeId: 'ET-ASSET',
        sourceId: 'SRC-06',
        sliceId: 'SLC-13',
        regionId: 'REG-05',
        locator: '区域 #2 · 4 号支路端子排',
        excerpt: '4 号支路铭牌明确直供东巷 #07 号路灯。',
        confidence: 0.94,
        rationale: '箱内电路标识确认供电从属关系。',
        status: 'verified',
      },
    ],
    relations: [
      {
        id: 'REL-07',
        relationTypeId: 'RT-LOCATED',
        fromNodeId: 'node-relay-r04',
        toNodeId: 'node-east-alley',
        sourceIds: ['SRC-04', 'SRC-06'],
        sliceIds: ['SLC-08', 'SLC-12', 'SLC-13'],
        evidenceNote: '开箱巡检照片确认位于东巷路口的 R-04 继电箱通过 4 号支路直供 #07 号路灯，且其 3 号光控接触器已氧化失效。',
        confidence: 0.96,
        status: 'verified',
        trustTier: 'routine',
      },
    ],
  },
  {
    presetId: 'PRESET-PDF-SENSOR',
    badge: '量化佐证',
    source: {
      id: 'SRC-07',
      title: '夜间红外客流统计报告 PDF',
      filename: 'Night_Footfall_Counter_Jun.pdf',
      modality: 'document',
      included: true,
      hasBlob: false,
      missingOriginalBlob: false,
      meta: 'PDF · 2 页 · 6 月 14–19 日',
      summary: '红外客流监测数据显示，21:00 后东巷夜间行人流量下降 62%，同期南街商业路段人流上升 48%。',
      dateRecorded: '2026-06-19',
      segments: [
        {
          id: 'SEG-08',
          locator: '第 1 页 · 表 1',
          text: '表 1（6 月 14–19 日，21:00–24:00）：东巷路口夜间通行人次较基线下降 62%；南街商业走廊同期客流上升 48%。',
        },
      ],
    },
    slices: [
      {
        id: 'SLC-14',
        sourceId: 'SRC-07',
        anchorId: 'SEG-08',
        method: 'text_span',
        locator: '第 1 页 · 表 1',
        headline: '21:00 后东巷客流锐减 62%，南街人流激增 48%',
        summary: '连续六晚的红外传感器计数从街区尺度量化印证了夜间行人避让东巷、向南街外溢的绕行规律。',
        fields: [
          { label: '东巷客流变化', value: '同比基线 -62%（21:00 后）' },
          { label: '南街客流变化', value: '同比基线 +48%（21:00 后）' },
        ],
        signals: ['东巷路口', '南街', '夜间客流变化'],
        themes: ['mobility'],
        boundary: '仅反映连续六晚的总体通行人次，未按年龄或性别分层统计。',
        rawQuote: '表 1（6 月 14–19 日，21:00–24:00）：东巷路口夜间通行人次较基线下降 62%；南街商业走廊同期客流上升 48%。',
        highlightSpan: '东巷路口夜间通行人次较基线下降 62%；南街商业走廊同期客流上升 48%',
        focused: true,
      },
    ],
    mentions: [
      {
        id: 'M-17',
        canonicalNodeId: 'node-south-street',
        canonicalName: '南街商业路段',
        entityTypeId: 'ET-PLACE',
        sourceId: 'SRC-07',
        sliceId: 'SLC-14',
        segmentId: 'SEG-08',
        locator: '第 1 页 · 表 1',
        excerpt: '南街商业走廊夜间客流上升 48%。',
        confidence: 0.95,
        rationale: '红外传感统计表直接给出南街客流增幅。',
        status: 'verified',
      },
    ],
    relations: [
      {
        id: 'REL-08',
        relationTypeId: 'RT-SPILLOVER',
        fromNodeId: 'node-east-alley',
        toNodeId: 'node-south-street',
        sourceIds: ['SRC-07', 'SRC-03'],
        sliceIds: ['SLC-14', 'SLC-07'],
        evidenceNote: '红外客流传感器统计（东巷 -62% / 南街 +48%）与现场巡检目击形成多源交叉印证。',
        confidence: 0.95,
        status: 'verified',
        trustTier: 'routine',
      },
    ],
  },
];

export const INITIAL_SLICES: DataSlice[] = [
  {
    id: 'SLC-01',
    sourceId: 'SRC-01',
    anchorId: 'SEG-01',
    method: 'text_span',
    locator: '第 2 页 · 工单 #WO-612',
    headline: '工单 #WO-612 记录 6 月 12 日已更换 #07 号路灯电源并结单',
    summary: '市政日志显示维修班组在 14:20 更换了东巷 #07 号路灯内部驱动电源，经日间台架通电导通测试后即标记为“已修复结单”。',
    fields: [
      { label: '工单编号', value: '#WO-612（已结单）' },
      { label: '测试条件', value: '仅日间台架通电测试' },
    ],
    signals: ['工单 #WO-612', '#07 号路灯', '东巷路口'],
    themes: ['contradiction', 'hardware'],
    boundary: '仅包含行政工单闭环记录，不含日落后照度或亮度实测数据。',
    rawQuote: '工单 #WO-612（6 月 12 日 14:20 已结单）：维修班组更换了东巷路口 #07 号路灯内部驱动电源，日间测试台通电导通正常。',
    highlightSpan: '14:20 已结单',
    focused: true,
  },
  {
    id: 'SLC-02',
    sourceId: 'SRC-01',
    anchorId: 'SEG-02',
    method: 'text_span',
    locator: '第 2 页 · 脚注 B',
    headline: '日间维修跳过了 R-04 壁挂继电箱的夜间负载复检',
    summary: '文档脚注 B 明确记录，因巡检处于日间窗口，负责黄昏切换的 R-04 壁挂继电箱未接受夜间吸合测试。',
    fields: [
      { label: '漏检组件', value: 'R-04 光控继电箱' },
      { label: '核查盲区', value: '未开展夜间负载吸合复测' },
    ],
    signals: ['R-04 继电箱', '#07 号路灯', '未做夜间复检'],
    themes: ['hardware', 'contradiction'],
    boundary: '揭示了维修流程中的夜间核验缺口，尚未直接证明 R-04 内部存在硬件损坏。',
    rawQuote: '光控切换装置（R-04 壁挂继电箱）当日处于日间巡检窗口，未执行夜间负载吸合复测。',
    highlightSpan: '未执行夜间负载吸合复测',
    focused: true,
  },
  {
    id: 'SLC-03',
    sourceId: 'SRC-02',
    anchorId: 'SEG-03',
    method: 'text_span',
    locator: '00:18 · 访谈记录',
    headline: '居民林女士反映 6 月 12 日报修后，每晚 21:00 后 #07 号路灯仍不亮',
    summary: '在市政工单宣布修复四天后，居民口述东巷路口一过 21:00 依然完全漆黑，形成首条来自日常经验的反证。',
    fields: [
      { label: '受访对象', value: '居民林女士' },
      { label: '失效时段', value: '每晚 21:00 之后' },
    ],
    signals: ['居民林女士', '#07 号路灯', '东巷路口', '修后夜间未亮'],
    themes: ['mobility'],
    boundary: '属于单户居民主观访谈证言，需与现场实测或视听记录交叉印证。',
    rawQuote: '他们说上周四就把 #07 号路灯修好了，但只要一过晚上九点，东巷路口还是伸手不见五指。',
    highlightSpan: '一过晚上九点，东巷路口还是伸手不见五指',
    focused: true,
  },
  {
    id: 'SLC-04',
    sourceId: 'SRC-02',
    anchorId: 'SEG-04',
    method: 'text_span',
    locator: '01:04 · 访谈记录',
    headline: '夜间通行者因漆黑主动放弃东巷，改走南街商铺照明段',
    summary: '居民林女士描述，晚间归家居民普遍避开熄灯后的东巷，转而借助南街沿街商铺的溢光完成最后一段步行。',
    fields: [
      { label: '行为模式', value: '夜间主动绕行' },
      { label: '替代路线', value: '南街商业路段' },
    ],
    signals: ['居民林女士', '南街', '夜间绕行'],
    themes: ['mobility'],
    boundary: '描述了清晰的个体与邻里避险动线，但缺乏街区尺度的通行人数统计。',
    rawQuote: '我下晚班回家都不敢再走东巷了，现在大家都绕道南街，那边沿街商铺的灯光至少能照亮人行道。',
    highlightSpan: '大家都绕道南街，那边沿街商铺的灯光至少能照亮人行道',
    focused: true,
  },
  {
    id: 'SLC-05',
    sourceId: 'SRC-03',
    anchorId: 'SEG-05',
    method: 'audio_window',
    locator: '00:02–00:14',
    headline: '6 月 18 日 22:15 巡检录音证实 #07 号路灯仍未点亮',
    summary: '带时间戳的现场巡检录音确认，在工单 #WO-612 结单六天后，东巷 #07 号路灯在夜间依然处于完全熄灭状态。',
    fields: [
      { label: '录音时间窗', value: '00:02–00:14（6 月 18 日 22:15）' },
      { label: '核验结论', value: '直接反驳 #WO-612 结单声明' },
    ],
    signals: ['工单 #WO-612', '#07 号路灯', '修后夜间未亮'],
    themes: ['contradiction'],
    boundary: '可确证 22:15 当时熄灭状态，单凭本段尚不足以定位上游故障部件。',
    rawQuote: '现在是 6 月 18 日 22:15，位于东巷路口。工单 #WO-612 显示六天前已修复，但 #07 号路灯此刻依然完全熄灭。',
    audioRangeSec: [2, 14],
    focused: true,
  },
  {
    id: 'SLC-06',
    sourceId: 'SRC-03',
    anchorId: 'SEG-06',
    method: 'audio_window',
    locator: '00:15–00:29',
    headline: 'R-04 继电箱每 10 秒发出咔嗒异响却无法吸合',
    summary: '巡检录音捕捉到 R-04 壁挂继电箱持续以约 0.1 Hz 频率发出机械咔嗒声，高度指向黄昏光控触点反复吸合失败。',
    fields: [
      { label: '声学事件', value: '0.1 Hz 继电器空跳咔嗒声' },
      { label: '疑似根因', value: 'R-04 光控接触器未能闭锁' },
    ],
    signals: ['R-04 继电箱', '#07 号路灯', '继电器咔嗒异响', '修后夜间未亮'],
    themes: ['hardware', 'contradiction'],
    boundary: '声学特征高度指向光控触点故障，仍待开箱目视检查确认物理损坏。',
    rawQuote: '靠近墙侧 R-04 壁挂继电箱能听到规律的咔嗒声——大约每十秒一次，听起来光控触点反复尝试吸合但始终失败。',
    audioRangeSec: [15, 29],
    focused: true,
  },
  {
    id: 'SLC-07',
    sourceId: 'SRC-03',
    anchorId: 'SEG-07',
    method: 'audio_window',
    locator: '00:31–00:44',
    headline: '巡检现场目击推婴儿车居民在东巷暗角折返改道南街',
    summary: '录音实时记录了两名推婴儿车的居民走到东巷漆黑拐角处随即止步折返，并转往照明更明亮的南街。',
    fields: [
      { label: '现场目击', value: '2 名推婴儿车居民折返' },
      { label: '改道方向', value: '转向南街明亮路段' },
    ],
    signals: ['东巷路口', '南街', '夜间绕行'],
    themes: ['mobility'],
    boundary: '单晚巡检期间的一次直观行为目击，尚未覆盖整周夜间人流均值。',
    rawQuote: '两名推着婴儿车的居民在东巷拐角停下后直接折返，改道走向灯光更亮的南街。',
    audioRangeSec: [31, 44],
    focused: true,
  },
  {
    id: 'SLC-08',
    sourceId: 'SRC-04',
    anchorId: 'REG-01',
    method: 'image_region',
    locator: '区域 #1 · 熄灭的 #07 号路灯',
    headline: '夜间照片定格 #07 号路灯完全无光，地面仅 1.8 lux',
    summary: '6 月 18 日 22:17 现场照片直接拍到灯头无任何发光输出，与 6 月 12 日维修结单记录形成直观视觉反差。',
    fields: [
      { label: '图像框选', value: '区域 #1（#07 号路灯灯头）' },
      { label: '实测照度', value: '1.8 lux（低于夜间安全阈值）' },
    ],
    signals: ['#07 号路灯', '修后夜间未亮', '东巷路口'],
    themes: ['contradiction', 'hardware'],
    boundary: '定格了 22:17 单一时刻的熄灯画面，单独看无法解释上游供电原因。',
    rawQuote: '6 月 18 日 22:17 实测 #07 号路灯完全无光输出（地面照度 1.8 lux）。',
    regionId: 'REG-01',
    focused: true,
  },
  {
    id: 'SLC-09',
    sourceId: 'SRC-04',
    anchorId: 'REG-03',
    method: 'image_region',
    locator: '区域 #3 · 南街商铺溢光带',
    headline: '南街商铺溢光形成视觉对比，持续吸附东巷绕行人流',
    summary: '同框画面右侧可见南街便利店与沿街商铺照亮整条人行道，解释了为何夜间行人稳定选择从暗区转向南街。',
    fields: [
      { label: '图像框选', value: '区域 #3（南街商铺溢光走廊）' },
      { label: '空间机制', value: '商业溢光替代市政照明' },
    ],
    signals: ['南街', '商铺溢光'],
    themes: ['mobility', 'contradiction'],
    boundary: '呈现了空间光环境反差，未直接测量南街具体的行人通行密度。',
    rawQuote: '南街便利店与商铺溢光形成明亮通行带，持续吸引夜间行人改道绕行。',
    regionId: 'REG-03',
    focused: true,
  },
  {
    id: 'SLC-10',
    sourceId: 'SRC-05',
    anchorId: 'KF-01',
    method: 'video_clip',
    locator: '00:04–00:16 · 画面帧 A',
    headline: '21:30 走查视频实录 #07 号路灯熄灭，东巷照度跌破 2 lux',
    summary: '连续移动镜头与同期口述共同证实，夜间走入东巷时 #07 号路灯头顶漆黑、地面台阶轮廓难以辨认。',
    fields: [
      { label: '视频时间窗', value: '00:04–00:16（画面帧 A）' },
      { label: '视觉特征', value: '#07 号路灯熄灭 · 地面 <2 lux' },
    ],
    signals: ['#07 号路灯', '东巷路口', '修后夜间未亮'],
    themes: ['contradiction', 'hardware'],
    boundary: '呈现 21:30 走查期间的连贯现场视听，但未覆盖后半夜时段。',
    rawQuote: '21:30 走入东巷路口，#07 号路灯头顶全黑，路面几乎无法辨认台阶边缘。',
    videoRangeSec: [4, 16],
    keyframeId: 'KF-01',
    focused: true,
  },
  {
    id: 'SLC-11',
    sourceId: 'SRC-05',
    anchorId: 'KF-02',
    method: 'video_clip',
    locator: '00:17–00:35 · 画面帧 B–C',
    headline: '视频完整记录三名行人在暗区边缘停步折返并汇入南街',
    summary: '从暗角边界折返到镜头右摇至明亮南街的连续画面，验证了局部照明失效如何直接重塑居民的夜间步行路径。',
    fields: [
      { label: '视频时间窗', value: '00:17–00:35（画面帧 B–C）' },
      { label: '行为样本', value: '3 名通勤行人原地折返改道' },
    ],
    signals: ['东巷路口', '南街', '夜间绕行'],
    themes: ['mobility'],
    boundary: '捕捉到清晰且具代表性的夜间折返过程，仍属于单晚抽样样本。',
    rawQuote: '三名通勤居民刚走到盲区边界便立刻回头，集体拐向光线充足的南街商业路段。',
    videoRangeSec: [17, 35],
    keyframeId: 'KF-02',
    focused: true,
  },
];

export const ONTOLOGY_LENSES: Record<
  Exclude<OntologyLensId, 'custom'>,
  {
    id: Exclude<OntologyLensId, 'custom'>;
    name: string;
    shortLabel: string;
    tagline: string;
    description: string;
    entityTypes: OntologyEntityType[];
    relationTypes: OntologyRelationType[];
  }
> = {
  balanced: {
    id: 'balanced',
    name: '社会技术综合视角',
    shortLabel: '社会技术视角',
    tagline: '兼顾照明设施、行政工单、夜间故障与居民出行行为',
    description: '同时追踪物理硬件、市政记录、故障事件与行人绕行路径，适合跨模态综合归因与矛盾审计。',
    entityTypes: [
      {
        id: 'ET-ASSET',
        name: '照明与配电设施',
        color: 'teal',
        description: '路灯灯具、杆体电源及光控继电箱等市政物理设备。',
        examples: '#07 号路灯、R-04 壁挂继电箱',
        origin: 'agent',
      },
      {
        id: 'ET-PLACE',
        name: '空间路段与点位',
        color: 'forest',
        description: '发生照明失效或行人绕行的街巷路口与商业走廊。',
        examples: '东巷路口、南街商业路段',
        origin: 'agent',
      },
      {
        id: 'ET-EVENT',
        name: '故障与现场状态',
        color: 'amber',
        description: '经实地观测确认的熄灯盲区、照度骤降或运行异常状态。',
        examples: '修后夜间未亮',
        origin: 'agent',
      },
      {
        id: 'ET-ACTOR',
        name: '涉事人物与群体',
        color: 'lapis',
        description: '受夜间照明影响的居民、夜间通勤者或现场巡检人员。',
        examples: '居民林女士',
        origin: 'agent',
      },
      {
        id: 'ET-RECORD',
        name: '市政工单与记录',
        color: 'plum',
        description: '官方报修单、结单日志及台账验收文档。',
        examples: '工单 #WO-612',
        origin: 'agent',
      },
    ],
    relationTypes: [
      {
        id: 'RT-LOCATED',
        name: '位于',
        label: '位于',
        fromTypeId: 'ET-ASSET',
        toTypeId: 'ET-PLACE',
        description: '将市政照明或配电设施锚定到具体街巷路口。',
        origin: 'agent',
      },
      {
        id: 'RT-REPAIRS',
        name: '维修记录指向',
        label: '维修记录指向',
        fromTypeId: 'ET-RECORD',
        toTypeId: 'ET-ASSET',
        description: '行政工单记录声称已对特定设施完成维修结单。',
        origin: 'agent',
      },
      {
        id: 'RT-AVOIDS',
        name: '夜间避开',
        label: '夜间避开',
        fromTypeId: 'ET-ACTOR',
        toTypeId: 'ET-PLACE',
        description: '居民或行人在 21:00 后主动避开漆黑盲区。',
        origin: 'agent',
      },
      {
        id: 'RT-DETOURS',
        name: '改道绕行',
        label: '改道绕行',
        fromTypeId: 'ET-ACTOR',
        toTypeId: 'ET-PLACE',
        description: '行人在避开暗区后转向灯光更充足的替代路段。',
        origin: 'agent',
      },
      {
        id: 'RT-CONTRADICTS',
        name: '证据矛盾',
        label: '反驳结单',
        fromTypeId: 'ET-EVENT',
        toTypeId: 'ET-RECORD',
        description: '现场夜间实测状态与行政工单“已修复”声明直接冲突。',
        origin: 'agent',
      },
      {
        id: 'RT-CAUSES',
        name: '触发故障',
        label: '触发',
        fromTypeId: 'ET-ASSET',
        toTypeId: 'ET-EVENT',
        description: '上游配电或光控硬件异常直接引发夜间熄灯故障。',
        origin: 'agent',
      },
      {
        id: 'RT-SPILLOVER',
        name: '客流外溢',
        label: '客流外溢至',
        fromTypeId: 'ET-PLACE',
        toTypeId: 'ET-PLACE',
        description: '暗区人流显著减少并持续向邻近明亮商业路段分流。',
        origin: 'agent',
      },
    ],
  },
  safety: {
    id: 'safety',
    name: '安全与感知视角',
    shortLabel: '安全与感知',
    tagline: '聚焦居民安全感知、暗区规避与商业溢光引流机制',
    description: '剥离行政维修台账，重点刻画夜间照明反差如何驱动行人感知风险并重塑步行选择。',
    entityTypes: [
      {
        id: 'ET-ACTOR',
        name: '夜间行人',
        color: 'lapis',
        description: '21:00 后在街区通行并受照明心理安全感影响的居民与通勤者。',
        examples: '居民林女士',
        origin: 'agent',
      },
      {
        id: 'ET-PLACE',
        name: '公共通行空间',
        color: 'forest',
        description: '具有明显明暗反差的街巷暗区与商业溢光替代通道。',
        examples: '东巷路口、南街商业路段',
        origin: 'agent',
      },
      {
        id: 'ET-EVENT',
        name: '照明安全隐患',
        color: 'amber',
        description: '降低可见度与安全感的持续熄灯或低照度盲区。',
        examples: '修后夜间未亮',
        origin: 'agent',
      },
      {
        id: 'ET-ASSET',
        name: '照明基础设施',
        color: 'teal',
        description: '决定路段可见度的路灯及光控开关节点。',
        examples: '#07 号路灯、R-04 壁挂继电箱',
        origin: 'agent',
      },
    ],
    relationTypes: [
      {
        id: 'RT-AVOIDS',
        name: '感知风险避开',
        label: '因漆黑避开',
        fromTypeId: 'ET-ACTOR',
        toTypeId: 'ET-PLACE',
        description: '行人因暗区不安全感主动放弃原定步行路径。',
        origin: 'agent',
      },
      {
        id: 'RT-DETOURS',
        name: '转向明亮路段',
        label: '改道前往',
        fromTypeId: 'ET-ACTOR',
        toTypeId: 'ET-PLACE',
        description: '行人被沿街商铺溢光吸引，形成稳定的夜间绕行路线。',
        origin: 'agent',
      },
      {
        id: 'RT-LOCATED',
        name: '照度覆盖点位',
        label: '位于',
        fromTypeId: 'ET-ASSET',
        toTypeId: 'ET-PLACE',
        description: '照明资产失效直接决定对应路段的夜间暗区范围。',
        origin: 'agent',
      },
      {
        id: 'RT-CAUSES',
        name: '引发暗区隐患',
        label: '导致',
        fromTypeId: 'ET-ASSET',
        toTypeId: 'ET-EVENT',
        description: '硬件未能点亮直接造成路段夜间低照度风险。',
        origin: 'agent',
      },
      {
        id: 'RT-SPILLOVER',
        name: '步行客流分流',
        label: '人流外溢至',
        fromTypeId: 'ET-PLACE',
        toTypeId: 'ET-PLACE',
        description: '暗区通行量萎缩并向明亮商业路段集中转移。',
        origin: 'agent',
      },
    ],
  },
  audit: {
    id: 'audit',
    name: '运维故障链视角',
    shortLabel: '运维故障链',
    tagline: '隔离工单验收漏洞、上游继电硬件与持续熄灯根因',
    description: '聚焦市政维修流程与配电链路，排查日间结单如何掩盖夜间光控接触器故障。',
    entityTypes: [
      {
        id: 'ET-ASSET',
        name: '配电与灯具资产',
        color: 'teal',
        description: '灯杆驱动电源、光控继电箱及分支供电回路。',
        examples: '#07 号路灯、R-04 壁挂继电箱',
        origin: 'agent',
      },
      {
        id: 'ET-RECORD',
        name: '运维工单台账',
        color: 'plum',
        description: '包含维修操作、测试条件与结单状态的官方工单。',
        examples: '工单 #WO-612',
        origin: 'agent',
      },
      {
        id: 'ET-EVENT',
        name: '未闭环故障',
        color: 'amber',
        description: '结单后依然在夜间复现的持续熄灯现象。',
        examples: '修后夜间未亮',
        origin: 'agent',
      },
      {
        id: 'ET-PLACE',
        name: '巡检点位',
        color: 'forest',
        description: '设备安装及夜间照度复测的物理坐标点。',
        examples: '东巷路口',
        origin: 'agent',
      },
    ],
    relationTypes: [
      {
        id: 'RT-REPAIRS',
        name: '声称已修复',
        label: '记录已修复',
        fromTypeId: 'ET-RECORD',
        toTypeId: 'ET-ASSET',
        description: '工单记录对目标设备实施了部件更换并关闭工单。',
        origin: 'agent',
      },
      {
        id: 'RT-CONTRADICTS',
        name: '证伪结单记录',
        label: '直接反驳',
        fromTypeId: 'ET-EVENT',
        toTypeId: 'ET-RECORD',
        description: '修后夜间熄灯实测直接推翻日间结单结论。',
        origin: 'agent',
      },
      {
        id: 'RT-CAUSES',
        name: '上游故障触发',
        label: '触发熄灯',
        fromTypeId: 'ET-ASSET',
        toTypeId: 'ET-EVENT',
        description: 'R-04 光控接触器失效导致夜间无法通电点亮。',
        origin: 'agent',
      },
      {
        id: 'RT-LOCATED',
        name: '布设于点位',
        label: '布设于',
        fromTypeId: 'ET-ASSET',
        toTypeId: 'ET-PLACE',
        description: '标定故障资产所在的实际街区巡检点位。',
        origin: 'agent',
      },
    ],
  },
};

export const CASE_04_LENSES: ReadonlyArray<ProjectLensItem> = [
  {
    id: 'balanced',
    slug: 'balanced',
    name: ONTOLOGY_LENSES.balanced.name,
    shortLabel: '社会技术视角',
    tagline: ONTOLOGY_LENSES.balanced.tagline,
    description: ONTOLOGY_LENSES.balanced.description,
    origin: 'seed',
    entityTypes: ONTOLOGY_LENSES.balanced.entityTypes,
    relationTypes: ONTOLOGY_LENSES.balanced.relationTypes,
  },
  {
    id: 'safety',
    slug: 'safety',
    name: ONTOLOGY_LENSES.safety.name,
    shortLabel: '安全与感知',
    tagline: ONTOLOGY_LENSES.safety.tagline,
    description: ONTOLOGY_LENSES.safety.description,
    origin: 'seed',
    entityTypes: ONTOLOGY_LENSES.safety.entityTypes,
    relationTypes: ONTOLOGY_LENSES.safety.relationTypes,
  },
  {
    id: 'audit',
    slug: 'audit',
    name: ONTOLOGY_LENSES.audit.name,
    shortLabel: '运维故障链',
    tagline: ONTOLOGY_LENSES.audit.tagline,
    description: ONTOLOGY_LENSES.audit.description,
    origin: 'seed',
    entityTypes: ONTOLOGY_LENSES.audit.entityTypes,
    relationTypes: ONTOLOGY_LENSES.audit.relationTypes,
  },
];

export const CASE_04_INITIAL_NODES: ReadonlyArray<CanonicalNodeRecord> = [
  {
    id: 'node-lamp-07',
    canonicalName: '#07 号路灯',
    aliases: ['东巷 #07 号灯杆', '7 号灯具'],
    primaryTypeId: 'ET-ASSET',
    description: '位于东巷路口的市政路灯，工单 #WO-612 记录 6 月 12 日更换驱动电源，但 6 月 16–18 日夜间仍未点亮。',
    layoutX: 355,
    layoutY: 110,
  },
  {
    id: 'node-east-alley',
    canonicalName: '东巷路口',
    aliases: ['东巷暗区'],
    primaryTypeId: 'ET-PLACE',
    description: '居民夜间归家必经路口，因 #07 号路灯熄灭在 21:00 后照度骤降至 2 lux 以下。',
    layoutX: 525,
    layoutY: 235,
  },
  {
    id: 'node-wo-612',
    canonicalName: '工单 #WO-612',
    aliases: ['6 月 12 日市政维修日志'],
    primaryTypeId: 'ET-RECORD',
    description: '市政照明维修工单，6 月 12 日 14:20 仅凭日间台架通电测试即标记为已修复结单。',
    layoutX: 150,
    layoutY: 255,
  },
  {
    id: 'node-lin',
    canonicalName: '居民林女士',
    aliases: ['林女士', '东巷住户'],
    primaryTypeId: 'ET-ACTOR',
    description: '接受 6 月 16 日夜间出行访谈的东巷居民，证言晚九点后被迫绕行南街。',
    layoutX: 755,
    layoutY: 120,
  },
  {
    id: 'node-south-street',
    canonicalName: '南街商业路段',
    aliases: ['南街'],
    primaryTypeId: 'ET-PLACE',
    description: '紧邻东巷的商业街区，沿街商铺溢光照亮人行道，承接了大量夜间绕行人流。',
    layoutX: 775,
    layoutY: 355,
  },
  {
    id: 'node-blackout',
    canonicalName: '修后夜间未亮',
    aliases: ['22:15 夜间漆黑', '东巷盲区熄灯'],
    primaryTypeId: 'ET-EVENT',
    description: '6 月 16–18 日多模态证据交叉证实的夜间持续熄灯状态（实测照度 1.8 lux）。',
    layoutX: 235,
    layoutY: 410,
  },
  {
    id: 'node-relay-r04',
    canonicalName: 'R-04 壁挂继电箱',
    aliases: ['R-04 光控继电器', '继电箱 R-04'],
    primaryTypeId: 'ET-ASSET',
    description: '东巷砖墙转角的上游光控切换箱，日间漏检且夜间每 10 秒发出未吸合咔嗒异响。',
    layoutX: 535,
    layoutY: 410,
  },
];

export const INITIAL_MENTIONS: EntityMention[] = [
  {
    id: 'M-01',
    canonicalNodeId: 'node-lamp-07',
    canonicalName: '#07 号路灯',
    entityTypeId: 'ET-ASSET',
    sourceId: 'SRC-01',
    sliceId: 'SLC-01',
    segmentId: 'SEG-01',
    locator: '第 2 页 · 工单 #WO-612',
    excerpt: '维修班组更换了东巷路口 #07 号路灯内部驱动电源。',
    confidence: 0.96,
    rationale: '市政工单明确提及的目标灯具编号。',
    status: 'verified',
  },
  {
    id: 'M-02',
    canonicalNodeId: 'node-lamp-07',
    canonicalName: '#07 号路灯',
    entityTypeId: 'ET-ASSET',
    sourceId: 'SRC-04',
    sliceId: 'SLC-08',
    regionId: 'REG-01',
    locator: '区域 #1 · 熄灭的 #07 号路灯',
    excerpt: '6 月 18 日 22:17 实测 #07 号路灯完全无光输出（1.8 lux）。',
    confidence: 0.95,
    rationale: '夜间实拍照片直接框定熄灭灯头。',
    status: 'verified',
  },
  {
    id: 'M-03',
    canonicalNodeId: 'node-lamp-07',
    canonicalName: '#07 号路灯',
    entityTypeId: 'ET-ASSET',
    sourceId: 'SRC-05',
    sliceId: 'SLC-10',
    anchorId: 'KF-01',
    locator: '00:04–00:16 · 画面帧 A',
    excerpt: '21:30 走入东巷路口，#07 号路灯头顶全黑。',
    confidence: 0.94,
    rationale: '夜间走查视频与口述同步证实熄灭状态。',
    status: 'verified',
  },
  {
    id: 'M-04',
    canonicalNodeId: 'node-east-alley',
    canonicalName: '东巷路口',
    entityTypeId: 'ET-PLACE',
    sourceId: 'SRC-01',
    sliceId: 'SLC-01',
    segmentId: 'SEG-01',
    locator: '第 2 页 · 工单 #WO-612',
    excerpt: '东巷路口 #07 号路灯内部驱动电源。',
    confidence: 0.95,
    rationale: '工单明确标明路灯所在街巷位置。',
    status: 'verified',
  },
  {
    id: 'M-05',
    canonicalNodeId: 'node-east-alley',
    canonicalName: '东巷路口',
    entityTypeId: 'ET-PLACE',
    sourceId: 'SRC-02',
    sliceId: 'SLC-03',
    segmentId: 'SEG-03',
    locator: '00:18 · 访谈记录',
    excerpt: '只要一过晚上九点，东巷路口还是伸手不见五指。',
    confidence: 0.93,
    rationale: '居民访谈明确指认夜间暗区所在路口。',
    status: 'verified',
  },
  {
    id: 'M-06',
    canonicalNodeId: 'node-east-alley',
    canonicalName: '东巷路口',
    entityTypeId: 'ET-PLACE',
    sourceId: 'SRC-05',
    sliceId: 'SLC-11',
    anchorId: 'KF-02',
    locator: '00:17–00:35 · 画面帧 B–C',
    excerpt: '三名通勤居民刚走到东巷暗区边界便立刻回头。',
    confidence: 0.94,
    rationale: '走查视频实录行人在东巷路口边界折返。',
    status: 'verified',
  },
  {
    id: 'M-07',
    canonicalNodeId: 'node-wo-612',
    canonicalName: '工单 #WO-612',
    entityTypeId: 'ET-RECORD',
    sourceId: 'SRC-01',
    sliceId: 'SLC-01',
    segmentId: 'SEG-01',
    locator: '第 2 页 · 工单 #WO-612',
    excerpt: '工单 #WO-612（6 月 12 日 14:20 已结单）。',
    confidence: 0.98,
    rationale: '市政日志原件中的官方工单编号。',
    status: 'verified',
  },
  {
    id: 'M-08',
    canonicalNodeId: 'node-lin',
    canonicalName: '居民林女士',
    entityTypeId: 'ET-ACTOR',
    sourceId: 'SRC-02',
    sliceId: 'SLC-03',
    segmentId: 'SEG-03',
    locator: '00:18 · 访谈记录',
    excerpt: '居民林女士反映 21:00 后东巷路口依旧漆黑。',
    confidence: 0.96,
    rationale: '访谈转录的受访居民主体。',
    status: 'verified',
  },
  {
    id: 'M-09',
    canonicalNodeId: 'node-south-street',
    canonicalName: '南街商业路段',
    entityTypeId: 'ET-PLACE',
    sourceId: 'SRC-02',
    sliceId: 'SLC-04',
    segmentId: 'SEG-04',
    locator: '01:04 · 访谈记录',
    excerpt: '现在大家都绕道南街，那边沿街商铺的灯光至少能照亮人行道。',
    confidence: 0.94,
    rationale: '居民访谈明确指出绕行目的地。',
    status: 'verified',
  },
  {
    id: 'M-10',
    canonicalNodeId: 'node-south-street',
    canonicalName: '南街商业路段',
    entityTypeId: 'ET-PLACE',
    sourceId: 'SRC-04',
    sliceId: 'SLC-09',
    regionId: 'REG-03',
    locator: '区域 #3 · 南街商铺溢光带',
    excerpt: '南街便利店与商铺溢光形成明亮通行带。',
    confidence: 0.92,
    rationale: '夜间实拍照片呈现南街商业溢光走廊。',
    status: 'verified',
  },
  {
    id: 'M-11',
    canonicalNodeId: 'node-blackout',
    canonicalName: '修后夜间未亮',
    entityTypeId: 'ET-EVENT',
    sourceId: 'SRC-03',
    sliceId: 'SLC-05',
    segmentId: 'SEG-05',
    locator: '00:02–00:14',
    excerpt: '工单 #WO-612 显示六天前已修复，但 #07 号路灯此刻依然完全熄灭。',
    confidence: 0.94,
    rationale: '夜间巡检录音确证修后持续熄灯。',
    status: 'verified',
  },
  {
    id: 'M-12',
    canonicalNodeId: 'node-blackout',
    canonicalName: '修后夜间未亮',
    entityTypeId: 'ET-EVENT',
    sourceId: 'SRC-04',
    sliceId: 'SLC-08',
    regionId: 'REG-01',
    locator: '区域 #1 · 熄灭的 #07 号路灯',
    excerpt: '6 月 18 日 22:17 实测 #07 号路灯完全无光输出（1.8 lux）。',
    confidence: 0.95,
    rationale: '照片照度实测与现场画面共同确认未亮。',
    status: 'verified',
  },
  {
    id: 'M-13',
    canonicalNodeId: 'node-relay-r04',
    canonicalName: 'R-04 壁挂继电箱',
    entityTypeId: 'ET-ASSET',
    sourceId: 'SRC-01',
    sliceId: 'SLC-02',
    segmentId: 'SEG-02',
    locator: '第 2 页 · 脚注 B',
    excerpt: '光控切换装置（R-04 壁挂继电箱）当日未执行夜间负载吸合复测。',
    confidence: 0.88,
    rationale: '文档脚注点名未在夜间测试的上游继电箱。',
    status: 'suggested',
  },
  {
    id: 'M-14',
    canonicalNodeId: 'node-relay-r04',
    canonicalName: 'R-04 壁挂继电箱',
    entityTypeId: 'ET-ASSET',
    sourceId: 'SRC-03',
    sliceId: 'SLC-06',
    segmentId: 'SEG-06',
    locator: '00:15–00:29',
    excerpt: '靠近墙侧 R-04 壁挂继电箱能听到规律的咔嗒声，大约每十秒一次。',
    confidence: 0.87,
    rationale: '现场录音捕捉到 R-04 异常空跳声，待开箱核验。',
    status: 'suggested',
  },
];

export const INITIAL_RELATIONS: RelationTriple[] = [
  {
    id: 'REL-01',
    relationTypeId: 'RT-LOCATED',
    fromNodeId: 'node-lamp-07',
    toNodeId: 'node-east-alley',
    sourceIds: ['SRC-01', 'SRC-04', 'SRC-05'],
    sliceIds: ['SLC-01', 'SLC-08', 'SLC-10'],
    evidenceNote: '市政工单 #WO-612、6 月 18 日夜间照片及 21:30 走查视频均一致定位 #07 号路灯位于东巷路口。',
    confidence: 0.97,
    status: 'verified',
    trustTier: 'routine',
    edgeNature: 'observed',
  },
  {
    id: 'REL-02',
    relationTypeId: 'RT-REPAIRS',
    fromNodeId: 'node-wo-612',
    toNodeId: 'node-lamp-07',
    sourceIds: ['SRC-01'],
    sliceIds: ['SLC-01'],
    evidenceNote: '市政维修日志记录工单 #WO-612 于 6 月 12 日 14:20 更换 #07 号路灯内部驱动电源并结单。',
    confidence: 0.98,
    status: 'verified',
    trustTier: 'routine',
    edgeNature: 'observed',
  },
  {
    id: 'REL-03',
    relationTypeId: 'RT-AVOIDS',
    fromNodeId: 'node-lin',
    toNodeId: 'node-east-alley',
    sourceIds: ['SRC-02', 'SRC-05'],
    sliceIds: ['SLC-03', 'SLC-11'],
    evidenceNote: '居民林女士口述 21:00 后不敢再走漆黑的东巷路口，且走查视频实录多名行人在暗区边缘折返。',
    confidence: 0.94,
    status: 'verified',
    trustTier: 'routine',
    edgeNature: 'observed',
  },
  {
    id: 'REL-04',
    relationTypeId: 'RT-DETOURS',
    fromNodeId: 'node-lin',
    toNodeId: 'node-south-street',
    sourceIds: ['SRC-02', 'SRC-04', 'SRC-05'],
    sliceIds: ['SLC-04', 'SLC-09', 'SLC-11'],
    evidenceNote: '夜间行人避开东巷后稳定改道南街，依托沿街商铺溢光带保障晚间步行可见度。',
    confidence: 0.93,
    status: 'verified',
    trustTier: 'routine',
    edgeNature: 'observed',
  },
  {
    id: 'REL-05',
    relationTypeId: 'RT-CONTRADICTS',
    fromNodeId: 'node-blackout',
    toNodeId: 'node-wo-612',
    sourceIds: ['SRC-01', 'SRC-02', 'SRC-03', 'SRC-04', 'SRC-05'],
    sliceIds: ['SLC-01', 'SLC-03', 'SLC-05', 'SLC-08', 'SLC-10'],
    evidenceNote: '跨文档、访谈、录音、照片与视频 5 源证据显示 #07 号路灯在 6 月 16–18 日夜间仍完全漆黑，与工单 #WO-612 “6 月 12 日已修复”声明形成核心矛盾。',
    confidence: 0.91,
    status: 'suggested',
    trustTier: 'high_stakes',
    edgeNature: 'tension',
  },
  {
    id: 'REL-06',
    relationTypeId: 'RT-CAUSES',
    fromNodeId: 'node-relay-r04',
    toNodeId: 'node-blackout',
    sourceIds: ['SRC-01', 'SRC-03'],
    sliceIds: ['SLC-02', 'SLC-06'],
    evidenceNote: '结合日志脚注 B（日间未复测 R-04 夜间吸合）与巡检录音中 R-04 每 10 秒空跳咔嗒声，推测上游光控继电故障引发夜间熄灯。',
    confidence: 0.85,
    status: 'suggested',
    trustTier: 'high_stakes',
    edgeNature: 'hypothesis',
  },
];

export const INITIAL_AGENT_MESSAGES: AgentMessage[] = [
  {
    id: 'MSG-01',
    role: 'agent',
    timestamp: '22:50',
    text: '你好，我是 Sidekick。当前案例已汇总 5 份多模态素材（共 11 条证据切片），涵盖文档、音频、照片与视频。你可以直接让我筛选矛盾切片、切换本体透镜，或在知识图谱中高亮待查张力并起草研究简报。',
  },
];

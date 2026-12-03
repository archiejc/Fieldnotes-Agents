export type SourceModality = 'document' | 'audio' | 'image' | 'video';
export type SourcesSubPageId = 'curation' | SourceModality;
export type StageId = 'sources' | 'ontology' | 'studio';
export type VerificationStatus = 'verified' | 'suggested' | 'rejected';
export type TrustTier = 'routine' | 'high_stakes';
export type EdgeNature = 'observed' | 'tension' | 'hypothesis';
export type EpistemicEdgeNature = EdgeNature;
export type ArtifactKind = 'framework' | 'design' | 'contradictions' | 'custom';
export type DeliverableKind = ArtifactKind | 'timeline';
export type DeliverableArtifactKind = DeliverableKind;
export type ExtendedArtifactKind = DeliverableKind;
export type PresetOntologyLensId = 'balanced' | 'safety' | 'audit';
export type OntologyLensId = PresetOntologyLensId;
export type PresetSliceFocusThemeId = 'all' | 'contradiction' | 'mobility' | 'hardware';
export type SliceFocusThemeId = PresetSliceFocusThemeId;

export type EntityColorKey = 'teal' | 'lapis' | 'amber' | 'crimson' | 'plum' | 'forest';

export type SourceAnchorKind =
  | 'paragraph'
  | 'speaker_turn'
  | 'table'
  | 'formula'
  | 'figure'
  | 'footnote'
  | 'audio_segment'
  | 'audio_event'
  | 'image_region'
  | 'video_keyframe';

export interface ProjectThemeItem {
  id: string;
  slug: string;
  label: string;
  takeaway: string;
  description: string;
  origin: 'seed' | 'agent' | 'user';
}

export interface OntologyLensConfig {
  id: string;
  slug?: string;
  name: string;
  shortLabel: string;
  tagline: string;
  description: string;
  origin?: 'seed' | 'agent' | 'user';
  entityTypes: OntologyEntityType[];
  relationTypes: OntologyRelationType[];
}

export interface CanonicalNodeMeta {
  id: string;
  canonicalName: string;
  primaryTypeId: string;
  layoutX: number;
  layoutY: number;
  aliases?: string[];
  description?: string;
}

export interface TextSegment {
  id: string;
  locator: string; // e.g. "Page 1 · #WO-612" or "Turn 02" or "00:15–00:29"
  speaker?: string;
  startTimeSec?: number;
  endTimeSec?: number;
  text: string;
}

export interface ImageRegion {
  id: string;
  label: string;
  x: number; // percentage 0..100
  y: number; // percentage 0..100
  w: number; // percentage 0..100
  h: number; // percentage 0..100
  caption: string;
}

export interface VideoKeyframe {
  id: string;
  timestampSec: number;
  locator: string;
  caption: string;
  scene: 'alley-approach' | 'pedestrian-detour' | (string & {});
}

export interface ProjectSource {
  id: string;
  title: string;
  filename: string;
  modality: SourceModality;
  included: boolean;
  meta: string;
  summary: string;
  dateRecorded: string;
  segments?: TextSegment[];
  imageUrl?: string;
  durationSec?: number;
  waveform?: number[];
  regions?: ImageRegion[];
  keyframes?: VideoKeyframe[];
  mimeType?: string | null;
  mediaUrl?: string | null;
  hasBlob?: boolean;
  blobKey?: string | null;
  ingestStatus?: 'ready' | 'processing' | 'failed';
  isStagedPreset?: boolean;
  presetId?: string | null;
}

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
  locator: string;
  segmentId?: string;
  regionId?: string;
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

export interface AgentActionChip {
  id: string;
  label: string;
  actionType:
    | 'focus_theme'
    | 'apply_lens'
    | 'goto_stage'
    | 'inspect_slice'
    | 'inspect_source'
    | 'approve_lead'
    | 'generate_artifact'
    | 'open_add_source'
    | 'open_model_setup'
    | 'induce_lenses';
  payload: string;
}

export interface ArtifactSection {
  heading: string;
  /** Ultra-concise 1-line scannable takeaway shown by default */
  takeaway: string;
  /** Full grounded prose revealed inline on click */
  body: string;
  citedEdgeIds: string[];
  citedNodeIds: string[];
}

export interface EvidenceGapAction {
  id: string;
  label: string;
  detail: string;
  actionType: 'ingest_preset' | 'open_add_source' | 'review_lead';
  payload: string;
}

export interface GeneratedArtifact {
  id?: string;
  kind: DeliverableKind;
  versionNo?: number;
  parentArtifactId?: string | null;
  customPrompt?: string;
  title: string;
  subtitle: string;
  generatedAtVersion: number;
  groundedNodeCount: number;
  groundedEdgeCount: number;
  sections: ArtifactSection[];
  evidenceGaps: EvidenceGapAction[];
  markdownContent?: string;
  createdAt?: string;
}

export type GraphCanvasFilter =
  | { kind: 'modality'; modality: SourceModality }
  | { kind: 'edgeNature'; nature: 'observed' | 'hypothesis' };

export interface PageUpdateNotice {
  stage: StageId;
  summary: string;
}

export interface AgentMessage {
  id: string;
  role: 'agent' | 'user';
  timestamp: string;
  stage?: StageId;
  text: string;
  actions?: AgentActionChip[];
  /** Optional confirmation badge when Sidekick directly updated the current stage */
  pageUpdate?: PageUpdateNotice;
  /** Optional rich grounded deliverable generated inline inside Sidekick */
  artifact?: GeneratedArtifact;
  artifactId?: string | null;
  artifactMarkdown?: string;
  modelSetupCard?: boolean;
}

export interface DataSlice {
  id: string;
  sourceId: string;
  anchorId: string;
  anchorKind?: SourceAnchorKind;
  pageNo?: number | null;
  structuredPayload?: Record<string, unknown> | null;
  method: string;
  locator: string;
  headline: string;
  summary: string;
  fields: ReadonlyArray<{ label: string; value: string }>;
  /** Schema-free recurring signals extracted at ingestion before any ontology exists */
  signals: ReadonlyArray<string>;
  themes: ReadonlyArray<string>;
  boundary: string;
  rawQuote?: string;
  highlightSpan?: string;
  audioRangeSec?: [number, number];
  videoRangeSec?: [number, number];
  regionId?: string;
  keyframeId?: string;
  focused: boolean;
}

export interface StagedPresetSource {
  presetId: string;
  source: ProjectSource;
  slices: DataSlice[];
  mentions: EntityMention[];
  relations: RelationTriple[];
}

export const SLICE_FOCUS_THEMES: ReadonlyArray<{
  id: SliceFocusThemeId;
  label: string;
  description: string;
}> = [
  {
    id: 'all',
    label: 'All',
    description: 'All curated slices across documents, audio, photos, and video.',
  },
  {
    id: 'contradiction',
    label: 'Repair vs. Darkness',
    description: 'Slices contrasting June 12 ticket closure with June 16–18 night outage evidence.',
  },
  {
    id: 'mobility',
    label: 'Nighttime Detours',
    description: 'Slices capturing pedestrian avoidance of East Alley and rerouting onto South Street.',
  },
  {
    id: 'hardware',
    label: 'Relay & Hardware',
    description: 'Slices isolating Lamp #07 and Wall Relay Cabinet R-04 physical and acoustic state.',
  },
];

export const CASE_DOSSIER_TITLE = 'Case #04 · East Alley Nighttime Mobility and Grid Audit';

export const STAGES: ReadonlyArray<{ id: StageId; step: string; label: string }> = [
  { id: 'sources', step: '01', label: 'Curate' },
  { id: 'ontology', step: '02', label: 'Ontology' },
  { id: 'studio', step: '03', label: 'Graph' },
];

export interface ModalityCurationMeta {
  modality: SourceModality;
  tabLabel: string;
  pageTitle: string;
  pipelineLabel: string;
  curationSummary: string;
}

export const MODALITY_ORDER_LIST: ReadonlyArray<SourceModality> = [
  'document',
  'audio',
  'image',
  'video',
];

export const MODALITY_CURATION_META: Record<SourceModality, ModalityCurationMeta> = {
  document: {
    modality: 'document',
    tabLabel: 'Documents',
    pageTitle: 'Document & Note Curation',
    pipelineLabel: 'OCR & Speaker-Turn Parser',
    curationSummary: 'Extracts work-order clauses, footnotes, and text interview turns.',
  },
  audio: {
    modality: 'audio',
    tabLabel: 'Audio',
    pageTitle: 'Field Audio Curation',
    pipelineLabel: 'ASR + Acoustic Event Slicer',
    curationSummary: 'Pairs spoken field observations with transient acoustic signatures.',
  },
  image: {
    modality: 'image',
    tabLabel: 'Photos',
    pageTitle: 'Site Photo Curation',
    pipelineLabel: 'Bounding-Region Vision Cropper',
    curationSummary: 'Isolates street hardware, stenciled poles, and ambient light zones.',
  },
  video: {
    modality: 'video',
    tabLabel: 'Video',
    pageTitle: 'Field Video Curation',
    pipelineLabel: 'Keyframe & Motion Event Slicer',
    curationSummary: 'Extracts time-indexed walk-through keyframes and pedestrian movement events.',
  },
};

export const MODALITY_READABLE: Record<SourceModality, string> = {
  document: 'Doc',
  audio: 'Audio',
  image: 'Photo',
  video: 'Video',
};

const SHORT_SOURCE_NAMES: Record<string, string> = {
  'Municipal Maintenance Log': 'Maintenance Log',
  'Resident Lin Interview Notes': 'Lin Interview',
  'Night Patrol Voice Memo': 'Patrol Audio',
  'East Alley Night Photo': 'Alley Night Photo',
  'East Alley Walk-Through Clip': 'Alley Video',
  'R-04 Daytime Cabinet Inspection': 'R-04 Inspection',
  'East Alley Footfall Sensor Export': 'Footfall Counter',
};

export function formatShortSourceName(title: string): string {
  return SHORT_SOURCE_NAMES[title] ?? title;
}

export function formatSliceSpot(
  slice: Pick<DataSlice, 'locator'>,
  source?: Pick<ProjectSource, 'title'>,
): string {
  const shortTitle = source ? formatShortSourceName(source.title) : '';
  const cleanLoc = slice.locator
    .replace(/^Page (\d+)\s*·\s*#WO-\d+$/i, 'p.$1')
    .replace(/^Page (\d+)\s*·\s*Footnote$/i, 'p.$1 note')
    .replace(/^Page (\d+)\s*·\s*Table\s*(\d+)$/i, 'p.$1 table $2')
    .replace(/^Turn (\d+)\s*·.*$/i, 'Turn $1')
    .replace(/^Box (#\d+).*$/i, 'Region $1');
  return shortTitle ? `${shortTitle} · ${cleanLoc}` : cleanLoc;
}

export const ENTITY_COLOR_STYLES: Record<
  EntityColorKey,
  {
    dot: string;
    text: string;
    subtleBg: string;
    border: string;
    strokeHex: string;
    fillHex: string;
  }
> = {
  teal: {
    dot: 'bg-[#0F766E] dark:bg-[#2DD4BF]',
    text: 'text-[#0F766E] dark:text-[#5EEAD4]',
    subtleBg: 'bg-[#0F766E]/10 dark:bg-[#2DD4BF]/15',
    border: 'border-[#0F766E]/30 dark:border-[#2DD4BF]/35',
    strokeHex: '#0F766E',
    fillHex: '#F0FDFA',
  },
  lapis: {
    dot: 'bg-[#1E40AF] dark:bg-[#60A5FA]',
    text: 'text-[#1E40AF] dark:text-[#93C5FD]',
    subtleBg: 'bg-[#1E40AF]/10 dark:bg-[#60A5FA]/15',
    border: 'border-[#1E40AF]/30 dark:border-[#60A5FA]/35',
    strokeHex: '#1E40AF',
    fillHex: '#EFF6FF',
  },
  amber: {
    dot: 'bg-[#B45309] dark:bg-[#FBBF24]',
    text: 'text-[#B45309] dark:text-[#FCD34D]',
    subtleBg: 'bg-[#B45309]/10 dark:bg-[#FBBF24]/15',
    border: 'border-[#B45309]/30 dark:border-[#FBBF24]/35',
    strokeHex: '#B45309',
    fillHex: '#FFFBEB',
  },
  crimson: {
    dot: 'bg-[#BE123C] dark:bg-[#FB7185]',
    text: 'text-[#BE123C] dark:text-[#FDA4AF]',
    subtleBg: 'bg-[#BE123C]/10 dark:bg-[#FB7185]/15',
    border: 'border-[#BE123C]/30 dark:border-[#FB7185]/35',
    strokeHex: '#BE123C',
    fillHex: '#FFF1F2',
  },
  plum: {
    dot: 'bg-[#6D28D9] dark:bg-[#C084FC]',
    text: 'text-[#6D28D9] dark:text-[#D8B4FE]',
    subtleBg: 'bg-[#6D28D9]/10 dark:bg-[#C084FC]/15',
    border: 'border-[#6D28D9]/30 dark:border-[#C084FC]/35',
    strokeHex: '#6D28D9',
    fillHex: '#F5F3FF',
  },
  forest: {
    dot: 'bg-[#14532D] dark:bg-[#34D399]',
    text: 'text-[#14532D] dark:text-[#6EE7B7]',
    subtleBg: 'bg-[#14532D]/10 dark:bg-[#34D399]/15',
    border: 'border-[#14532D]/30 dark:border-[#34D399]/35',
    strokeHex: '#14532D',
    fillHex: '#F0FDF4',
  },
};

export const INITIAL_SOURCES: ProjectSource[] = [
  {
    id: 'SRC-01',
    title: 'Municipal Maintenance Log',
    filename: 'Municipal_Lighting_Audit_Jun.pdf',
    modality: 'document',
    included: true,
    meta: 'PDF · 2 pages · Public Works',
    dateRecorded: 'June 12, 2026',
    summary:
      'Work-order closure log recording driver swap on Lamp #07 without post-dusk luminance check.',
    segments: [
      {
        id: 'S01-P1',
        locator: 'Page 1 · #WO-612',
        text: 'Ticket #WO-612 closed on June 12: Field crew replaced internal driver power unit on Lamp #07 at East Alley Junction at 14:20.',
      },
      {
        id: 'S01-P2',
        locator: 'Page 2 · Footnote',
        text: 'Daytime bench continuity passed; dusk photoresistor trigger on Wall Relay Cabinet R-04 was not tested prior to ticket closure.',
      },
    ],
  },
  {
    id: 'SRC-02',
    title: 'Resident Lin Interview Notes',
    filename: 'Interview_Resident_Lin.txt',
    modality: 'document',
    included: true,
    meta: 'Notes · 3 turns · Interview',
    dateRecorded: 'June 16, 2026',
    summary:
      'Commuter interview describing evening detours away from East Alley onto lit South Street.',
    segments: [
      {
        id: 'S02-T1',
        locator: 'Turn 01 · 21:05',
        speaker: 'Researcher',
        text: 'Can you walk me through how your route home from the station changed this month?',
      },
      {
        id: 'S02-T2',
        locator: 'Turn 02 · 21:06',
        speaker: 'Resident Lin',
        text: 'Ever since Lamp #07 went dark at East Alley Junction, I avoid cutting through there after 9 PM and detour down South Street where the cafe storefronts stay lit.',
      },
      {
        id: 'S02-T3',
        locator: 'Turn 03 · 21:08',
        speaker: 'Resident Lin',
        text: 'Even this Tuesday night—four days after the city said they fixed it—that corner was still pitch black.',
      },
    ],
  },
  {
    id: 'SRC-03',
    title: 'Night Patrol Voice Memo',
    filename: 'Patrol_Walkthrough_Jun18.mp3',
    modality: 'audio',
    included: true,
    meta: 'Audio · 00:29 · Field Recording',
    dateRecorded: 'June 18, 2026 · 22:15',
    durationSec: 29,
    waveform: [
      22, 38, 64, 52, 75, 44, 30, 58, 84, 92, 67, 48, 35, 62, 79, 88, 54, 41, 69, 95, 73, 50, 36,
      60,
    ],
    summary:
      'On-site recording beneath Lamp #07 six days after #WO-612, capturing audible 10s R-04 relay clicks.',
    segments: [
      {
        id: 'S03-A1',
        locator: '00:00–00:14',
        startTimeSec: 0,
        endTimeSec: 14,
        speaker: 'Field Observer',
        text: 'June 18, 10:15 PM at East Alley Junction. Rain just stopped; Lamp #07 overhead is completely unlit despite Work Order #WO-612.',
      },
      {
        id: 'S03-A2',
        locator: '00:15–00:29',
        startTimeSec: 15,
        endTimeSec: 29,
        speaker: 'Field Observer',
        text: 'Standing next to Wall Relay Cabinet R-04—you can hear the dusk timer clicking every ten seconds, failing to latch power to the pole.',
      },
    ],
  },
  {
    id: 'SRC-04',
    title: 'East Alley Night Photo',
    filename: 'East_Alley_Corner_Night_07.jpg',
    modality: 'image',
    included: true,
    meta: 'Photo · 16:9 · Site Evidence',
    dateRecorded: 'June 18, 2026 · 22:17',
    imageUrl: '/src/assets/images/east_alley_night_lamp_1795848856948.jpg',
    summary:
      'Nighttime site photo showing unlit pole #07, corner relay box R-04, and warm South Street glow.',
    regions: [
      {
        id: 'REG-01',
        label: 'Box #1 · Lamp #07 Pole',
        x: 25,
        y: 12,
        w: 10,
        h: 76,
        caption: 'Stenciled #07 post standing unlit above wet alley asphalt.',
      },
      {
        id: 'REG-02',
        label: 'Box #2 · Wall Relay Cabinet R-04',
        x: 38,
        y: 36,
        w: 9,
        h: 17,
        caption: 'Weatherproof electrical junction box mounted on brick corner.',
      },
      {
        id: 'REG-03',
        label: 'Box #3 · South Street Glow',
        x: 58,
        y: 34,
        w: 13,
        h: 22,
        caption: 'Warm cafe illumination drawing night foot traffic.',
      },
    ],
  },
  {
    id: 'SRC-05',
    title: 'East Alley Walk-Through Clip',
    filename: 'East_Alley_Walkthrough_Jun18.mp4',
    modality: 'video',
    included: true,
    meta: 'Video · 00:18 · Street Footage',
    dateRecorded: 'June 18, 2026 · 22:18',
    durationSec: 18,
    imageUrl: '/src/assets/images/east_alley_night_lamp_1795848856948.jpg',
    summary:
      '18-second handheld walk-through showing zero illumination under Lamp #07 and three pedestrians turning back toward South Street.',
    keyframes: [
      {
        id: 'KF-01',
        timestampSec: 3,
        locator: '00:00–00:08',
        caption: 'Handheld pan approaching dark East Alley corner beneath unlit luminaire #07.',
        scene: 'alley-approach',
      },
      {
        id: 'KF-02',
        timestampSec: 13,
        locator: '00:08–00:18',
        caption: 'Three night-shift pedestrians pause at wet puddle and turn back toward South Street glow.',
        scene: 'pedestrian-detour',
      },
    ],
    segments: [
      {
        id: 'S05-V1',
        locator: '00:00–00:08',
        startTimeSec: 0,
        endTimeSec: 8,
        text: 'Approaching East Alley Junction on foot: zero light cone below Lamp #07 across wet asphalt.',
      },
      {
        id: 'S05-V2',
        locator: '00:08–00:18',
        startTimeSec: 8,
        endTimeSec: 18,
        text: 'Three night-shift pedestrians halt at the dark puddle and reverse course toward lit South Street.',
      },
    ],
  },
];

export const STAGED_PRESET_SOURCES: StagedPresetSource[] = [
  {
    presetId: 'PRESET-IMG-RELAY',
    source: {
      id: 'SRC-06',
      title: 'R-04 Cabinet Inspection Photo',
      filename: 'Relay_Cabinet_R04_Inspection.jpg',
      modality: 'image',
      included: true,
      meta: 'Photo · 4:3 · Hardware Inspection',
      dateRecorded: 'June 19, 2026 · 10:40',
      imageUrl: '/src/assets/images/junction_box_inspection_1795848857373.jpg',
      summary:
        'Close-up inside R-04 confirming upper driver REPLACED while lower dusk contactor stays oxidized.',
      regions: [
        {
          id: 'REG-06-1',
          label: 'Box #1 · REPLACED Driver Tag',
          x: 46,
          y: 35,
          w: 16,
          h: 26,
          caption: 'Yellow REPLACED maintenance tag attached to upper driver unit.',
        },
        {
          id: 'REG-06-2',
          label: 'Box #2 · Oxidized Dusk Contactor',
          x: 41,
          y: 57,
          w: 14,
          h: 15,
          caption: 'Lower relay terminal block showing unserviced oxidation.',
        },
      ],
    },
    mentions: [
      {
        id: 'M-10',
        canonicalNodeId: 'node-relay-r04',
        canonicalName: 'Wall Relay Cabinet R-04',
        entityTypeId: 'ET-ASSET',
        sourceId: 'SRC-06',
        sliceId: 'SLC-13',
        anchorId: 'REG-06-2',
        locator: 'Box #2 · Oxidized Contactor',
        regionId: 'REG-06-2',
        excerpt: 'Lower relay terminal block showing unserviced oxidation inside R-04.',
        confidence: 0.94,
        rationale: 'Visual inspection matches Relay Cabinet R-04 in document & audio.',
        status: 'suggested',
      },
      {
        id: 'M-11',
        canonicalNodeId: 'node-wo-612',
        canonicalName: 'Work Order #WO-612',
        entityTypeId: 'ET-RECORD',
        sourceId: 'SRC-06',
        sliceId: 'SLC-12',
        anchorId: 'REG-06-1',
        locator: 'Box #1 · REPLACED Tag',
        regionId: 'REG-06-1',
        excerpt: 'Yellow REPLACED tag corroborates June 12 driver swap.',
        confidence: 0.91,
        rationale: 'Physical maintenance tag links directly to Ticket #WO-612.',
        status: 'verified',
      },
    ],
    relations: [
      {
        id: 'REL-07',
        relationTypeId: 'RT-CAUSES',
        fromNodeId: 'node-relay-r04',
        toNodeId: 'node-blackout',
        sourceIds: ['SRC-06', 'SRC-03'],
        sliceIds: ['SLC-13', 'SLC-06'],
        evidenceNote:
          'Oxidized dusk contactor inside R-04 explains nocturnal failure despite new driver.',
        confidence: 0.95,
        status: 'suggested',
        trustTier: 'high_stakes',
        edgeNature: 'hypothesis',
        judgmentReason: 'Hardware root-cause confirmation across photo & audio',
      },
    ],
    slices: [
      {
        id: 'SLC-12',
        sourceId: 'SRC-06',
        anchorId: 'REG-06-1',
        method: 'Vision Crop',
        locator: 'Box #1',
        headline: 'REPLACED tag verified on upper power driver',
        summary: 'Cabinet inspection confirms the June 12 driver swap under #WO-612.',
        fields: [
          { label: 'Component', value: 'Upper driver unit' },
          { label: 'Tag', value: 'REPLACED (June 12)' },
        ],
        signals: ['Work Order #WO-612', 'Relay Cabinet R-04'],
        themes: ['hardware', 'contradiction'],
        regionId: 'REG-06-1',
        boundary: 'Confirms daytime swap; does not validate night switching.',
        focused: true,
      },
      {
        id: 'SLC-13',
        sourceId: 'SRC-06',
        anchorId: 'REG-06-2',
        method: 'Vision Crop',
        locator: 'Box #2',
        headline: 'Unserviced oxidation on lower dusk contactor block',
        summary: 'Close-up inside R-04 reveals heavy oxidation on dusk contactor terminals.',
        fields: [
          { label: 'Component', value: 'R-04 dusk contactor' },
          { label: 'State', value: 'Oxidized / unserviced' },
        ],
        signals: ['Relay Cabinet R-04', 'Post-Repair Darkness'],
        themes: ['hardware', 'contradiction'],
        regionId: 'REG-06-2',
        boundary: 'Physical root-cause proof matching June 18 10s clicking audio.',
        focused: true,
      },
    ],
  },
  {
    presetId: 'PRESET-PDF-SENSOR',
    source: {
      id: 'SRC-07',
      title: 'Pedestrian Footfall Counter PDF',
      filename: 'Footfall_Counter_Log_W24.pdf',
      modality: 'document',
      included: true,
      meta: 'PDF · 1 page · Mobility Sensor',
      dateRecorded: 'June 20, 2026',
      summary:
        'Infrared counter comparing post-21:00 footfall: East Alley (-62%) vs South Street (+48%).',
      segments: [
        {
          id: 'S07-P1',
          locator: 'Page 1 · Table 3',
          text: 'Post-21:00 pedestrian passages at East Alley Junction dropped 62% between June 5 and June 19, while South Street evening passages rose 48%.',
        },
      ],
    },
    slices: [
      {
        id: 'SLC-14',
        sourceId: 'SRC-07',
        anchorId: 'S07-P1',
        method: 'OCR Table',
        locator: 'Page 1 · Table 3',
        headline: 'Night footfall: East Alley -62% · South Street +48%',
        summary: 'Infrared counter log quantifies corridor-level rerouting post-21:00.',
        fields: [
          { label: 'East Alley', value: '-62% post-21:00' },
          { label: 'South Street', value: '+48% post-21:00' },
        ],
        signals: ['East Alley Junction', 'South Street'],
        themes: ['mobility'],
        rawQuote:
          'Post-21:00 pedestrian passages at East Alley Junction dropped 62% between June 5 and June 19, while South Street evening passages rose 48%.',
        highlightSpan: 'dropped 62% between June 5 and June 19, while South Street evening passages rose 48%',
        boundary: 'Aggregate corridor shift; does not distinguish individual motives.',
        focused: true,
      },
    ],
    mentions: [
      {
        id: 'M-12',
        canonicalNodeId: 'node-east-alley',
        canonicalName: 'East Alley Junction',
        entityTypeId: 'ET-PLACE',
        sourceId: 'SRC-07',
        sliceId: 'SLC-14',
        anchorId: 'S07-P1',
        locator: 'Page 1 · Table 3',
        segmentId: 'S07-P1',
        excerpt: 'Post-21:00 pedestrian passages at East Alley Junction dropped 62%',
        confidence: 0.96,
        rationale: 'Quantitative corridor match with interview and video location.',
        status: 'verified',
      },
    ],
    relations: [
      {
        id: 'REL-08',
        relationTypeId: 'RT-CAUSES',
        fromNodeId: 'node-blackout',
        toNodeId: 'node-south-street',
        sourceIds: ['SRC-07', 'SRC-02'],
        sliceIds: ['SLC-14', 'SLC-03'],
        evidenceNote: '62% drop in East Alley night footfall aligns with +48% spillover onto South Street.',
        confidence: 0.89,
        status: 'suggested',
        trustTier: 'high_stakes',
        edgeNature: 'hypothesis',
        judgmentReason: 'Corridor-level causal attribution (89% confidence)',
      },
    ],
  },
];

export const INITIAL_SLICES: DataSlice[] = [
  {
    id: 'SLC-01',
    sourceId: 'SRC-01',
    anchorId: 'S01-P1',
    method: 'OCR Record',
    locator: 'Page 1 · #WO-612',
    headline: 'Daytime driver replacement logged on Lamp #07',
    summary: 'Public Works closed #WO-612 on June 12 at 14:20 after replacing Lamp #07 driver unit.',
    fields: [
      { label: 'Asset', value: 'Lamp #07' },
      { label: 'Logged', value: 'June 12 · 14:20' },
    ],
    signals: ['Lamp #07', 'East Alley Junction', 'Work Order #WO-612'],
    themes: ['contradiction', 'hardware'],
    rawQuote:
      'Ticket #WO-612 closed on June 12: Field crew replaced internal driver power unit on Lamp #07 at East Alley Junction at 14:20.',
    highlightSpan: 'replaced internal driver power unit on Lamp #07',
    boundary: 'Establishes daytime component swap; does not verify nighttime illumination.',
    focused: true,
  },
  {
    id: 'SLC-02',
    sourceId: 'SRC-01',
    anchorId: 'S01-P2',
    method: 'OCR Footnote',
    locator: 'Page 2 · Footnote',
    headline: 'Dusk photoresistor trigger left untested before closure',
    summary: 'Audit footnote notes Wall Relay Cabinet R-04 dusk trigger went untested.',
    fields: [
      { label: 'Component', value: 'Relay Cabinet R-04' },
      { label: 'Gap', value: 'Dusk trigger untested' },
    ],
    signals: ['Relay Cabinet R-04', 'Work Order #WO-612'],
    themes: ['contradiction', 'hardware'],
    rawQuote:
      'Daytime bench continuity passed; dusk photoresistor trigger on Wall Relay Cabinet R-04 was not tested prior to ticket closure.',
    highlightSpan: 'dusk photoresistor trigger on Wall Relay Cabinet R-04 was not tested',
    boundary: 'Documents procedural omission; does not alone confirm hardware failure.',
    focused: true,
  },
  {
    id: 'SLC-03',
    sourceId: 'SRC-02',
    anchorId: 'S02-T2',
    method: 'Speaker Turn',
    locator: 'Turn 02 · 21:06',
    headline: 'Commuter detours from dark East Alley onto South Street',
    summary: 'Resident Lin avoids East Alley after 21:00 and detours down cafe-lit South Street.',
    fields: [
      { label: 'Speaker', value: 'Resident Lin' },
      { label: 'Route', value: 'East Alley → South Street' },
    ],
    signals: ['Lamp #07', 'East Alley Junction', 'South Street', 'Resident Lin'],
    themes: ['mobility'],
    rawQuote:
      'Ever since Lamp #07 went dark at East Alley Junction, I avoid cutting through there after 9 PM and detour down South Street where the cafe storefronts stay lit.',
    highlightSpan: 'avoid cutting through there after 9 PM and detour down South Street',
    boundary: 'Single commuter route shift; does not measure neighborhood volume.',
    focused: true,
  },
  {
    id: 'SLC-04',
    sourceId: 'SRC-02',
    anchorId: 'S02-T3',
    method: 'Speaker Turn',
    locator: 'Turn 03 · 21:08',
    headline: 'Corner still pitch black four days after repair claim',
    summary: 'Resident Lin reports East Alley remained dark on Tuesday night (June 16).',
    fields: [
      { label: 'Observed', value: 'June 16 · Night' },
      { label: 'Condition', value: 'Pitch black' },
    ],
    signals: ['East Alley Junction', 'Post-Repair Darkness', 'Work Order #WO-612', 'Resident Lin'],
    themes: ['contradiction', 'mobility'],
    rawQuote:
      'Even this Tuesday night—four days after the city said they fixed it—that corner was still pitch black.',
    highlightSpan: 'four days after the city said they fixed it—that corner was still pitch black',
    boundary: 'Witness report contradicting recovery; does not identify electrical root cause.',
    focused: true,
  },
  {
    id: 'SLC-05',
    sourceId: 'SRC-03',
    anchorId: 'S03-A1',
    method: 'ASR + Audio',
    locator: '00:00–00:14',
    headline: 'Patrol audio verifies Lamp #07 unlit six days post-repair',
    summary: 'June 18 recording confirms Lamp #07 overhead remains dark despite closed #WO-612.',
    fields: [
      { label: 'Observed', value: 'June 18 · 22:15' },
      { label: 'Clip', value: '00:00–00:14 (14s)' },
    ],
    signals: ['Lamp #07', 'East Alley Junction', 'Work Order #WO-612', 'Post-Repair Darkness'],
    themes: ['contradiction'],
    audioRangeSec: [0, 14],
    rawQuote:
      'June 18, 10:15 PM at East Alley Junction. Rain just stopped; Lamp #07 overhead is completely unlit despite Work Order #WO-612.',
    highlightSpan: 'Lamp #07 overhead is completely unlit despite Work Order #WO-612',
    boundary: 'Timestamped field verification of nocturnal blackout six days post-repair.',
    focused: true,
  },
  {
    id: 'SLC-06',
    sourceId: 'SRC-03',
    anchorId: 'S03-A2',
    method: 'ASR + Acoustic',
    locator: '00:15–00:29',
    headline: 'Audible 10-second dusk relay click failing to latch',
    summary: 'Audio beside Wall Relay Cabinet R-04 captures recurring 10-second unlatched click.',
    fields: [
      { label: 'Component', value: 'Relay Cabinet R-04' },
      { label: 'Acoustic', value: '0.1 Hz unlatched click' },
    ],
    signals: ['Relay Cabinet R-04', 'Lamp #07', 'Post-Repair Darkness'],
    themes: ['contradiction', 'hardware'],
    audioRangeSec: [15, 29],
    rawQuote:
      'Standing next to Wall Relay Cabinet R-04—you can hear the dusk timer clicking every ten seconds, failing to latch power to the pole.',
    highlightSpan: 'dusk timer clicking every ten seconds, failing to latch power',
    boundary: 'Isolates switching fault at R-04; interior wear requires opening cabinet.',
    focused: true,
  },
  {
    id: 'SLC-07',
    sourceId: 'SRC-04',
    anchorId: 'REG-01',
    method: 'Vision Crop',
    locator: 'Box #1',
    headline: 'Unlit stenciled #07 luminaire over wet alley asphalt',
    summary: 'Night photo region #1 isolates pole #07 with zero downward light cone.',
    fields: [
      { label: 'Asset', value: 'Lamp #07 Pole' },
      { label: 'State', value: 'Unlit luminaire' },
    ],
    signals: ['Lamp #07', 'Post-Repair Darkness'],
    themes: ['contradiction', 'hardware'],
    regionId: 'REG-01',
    boundary: 'Photographic proof matching pole stencil #07 to nocturnal blackout.',
    focused: true,
  },
  {
    id: 'SLC-08',
    sourceId: 'SRC-04',
    anchorId: 'REG-02',
    method: 'Vision Crop',
    locator: 'Box #2',
    headline: 'Wall Relay Cabinet R-04 mounted beside dark pole',
    summary: 'Night photo region #2 anchors weatherproof cabinet R-04 on adjacent brick wall.',
    fields: [
      { label: 'Component', value: 'Relay Cabinet R-04' },
      { label: 'Placement', value: 'Brick corner wall' },
    ],
    signals: ['Relay Cabinet R-04', 'Lamp #07'],
    themes: ['hardware'],
    regionId: 'REG-02',
    boundary: 'Establishes physical proximity between R-04 and Lamp #07; door closed.',
    focused: true,
  },
  {
    id: 'SLC-09',
    sourceId: 'SRC-04',
    anchorId: 'REG-03',
    method: 'Vision Crop',
    locator: 'Box #3',
    headline: 'Warm commercial storefront light along South Street',
    summary: 'Night photo region #3 captures ambient shopfront illumination along South Street.',
    fields: [
      { label: 'Corridor', value: 'South Street' },
      { label: 'Illumination', value: 'Storefront spillover' },
    ],
    signals: ['South Street'],
    themes: ['mobility'],
    regionId: 'REG-03',
    boundary: 'Visual confirmation of ambient lighting pull factor.',
    focused: true,
  },
  {
    id: 'SLC-10',
    sourceId: 'SRC-05',
    anchorId: 'S05-V1',
    method: 'Video Keyframe',
    locator: '00:00–00:08',
    headline: 'Walk-through footage shows zero light cone under Lamp #07',
    summary: 'Handheld night video confirms pitch-dark alley approach under stenciled pole #07.',
    fields: [
      { label: 'Clip', value: '00:00–00:08 (8s)' },
      { label: 'Asset', value: 'Lamp #07' },
    ],
    signals: ['Lamp #07', 'East Alley Junction', 'Post-Repair Darkness'],
    themes: ['contradiction', 'hardware'],
    videoRangeSec: [0, 8],
    keyframeId: 'KF-01',
    rawQuote: 'Approaching East Alley Junction on foot: zero light cone below Lamp #07 across wet asphalt.',
    highlightSpan: 'zero light cone below Lamp #07',
    boundary: 'Continuous motion footage confirming post-repair darkness; no interior cabinet view.',
    focused: true,
  },
  {
    id: 'SLC-11',
    sourceId: 'SRC-05',
    anchorId: 'S05-V2',
    method: 'Video Motion',
    locator: '00:08–00:18',
    headline: 'Video captures 3 night pedestrians reversing toward South Street',
    summary: 'Street footage shows three commuters stopping at wet dark corner and turning back to South Street.',
    fields: [
      { label: 'Clip', value: '00:08–00:18 (10s)' },
      { label: 'Observed', value: '3 pedestrians reverse' },
    ],
    signals: ['East Alley Junction', 'South Street'],
    themes: ['mobility'],
    videoRangeSec: [8, 18],
    keyframeId: 'KF-02',
    rawQuote: 'Three night-shift pedestrians halt at the dark puddle and reverse course toward lit South Street.',
    highlightSpan: 'reverse course toward lit South Street',
    boundary: 'Direct behavioral video proof of night detours within a 10-second window.',
    focused: true,
  },
];

export const ONTOLOGY_LENSES: Record<
  OntologyLensId,
  {
    name: string;
    tagline: string;
    entityTypes: OntologyEntityType[];
    relationTypes: OntologyRelationType[];
  }
> = {
  balanced: {
    name: 'Socio-Technical Detective Schema',
    tagline: 'Connects human mobility behavior, physical grid hardware, and official maintenance records.',
    entityTypes: [
      {
        id: 'ET-ACTOR',
        name: 'Actor',
        color: 'teal',
        description: 'Residents, commuters, field observers, or municipal crews.',
        examples: 'Resident Lin, Night Pedestrians',
        origin: 'agent',
      },
      {
        id: 'ET-PLACE',
        name: 'Corridor',
        color: 'lapis',
        description: 'Streets, alleyways, intersections, and lit refuge zones.',
        examples: 'East Alley Junction, South Street',
        origin: 'agent',
      },
      {
        id: 'ET-ASSET',
        name: 'GridAsset',
        color: 'amber',
        description: 'Physical lighting poles, power drivers, and relay cabinets.',
        examples: 'Lamp #07, Wall Relay Cabinet R-04',
        origin: 'agent',
      },
      {
        id: 'ET-INCIDENT',
        name: 'Condition',
        color: 'crimson',
        description: 'Observable failures, nocturnal blackouts, or hardware malfunctions.',
        examples: 'Post-Repair Darkness',
        origin: 'agent',
      },
      {
        id: 'ET-RECORD',
        name: 'OfficialRecord',
        color: 'plum',
        description: 'Work orders, audit tickets, and maintenance claims.',
        examples: 'Work Order #WO-612',
        origin: 'agent',
      },
    ],
    relationTypes: [
      {
        id: 'RT-AVOIDS',
        name: 'AVOIDS_AT_NIGHT',
        label: 'avoids at night',
        fromTypeId: 'ET-ACTOR',
        toTypeId: 'ET-PLACE',
        description: 'Actor alters route to bypass an unlit or unsafe corridor.',
        origin: 'agent',
      },
      {
        id: 'RT-DETOURS',
        name: 'DETOURS_TO',
        label: 'detours to',
        fromTypeId: 'ET-ACTOR',
        toTypeId: 'ET-PLACE',
        description: 'Actor shifts nighttime travel onto a brighter alternative street.',
        origin: 'agent',
      },
      {
        id: 'RT-LOCATED',
        name: 'LOCATED_AT',
        label: 'located at',
        fromTypeId: 'ET-ASSET',
        toTypeId: 'ET-PLACE',
        description: 'Anchors physical equipment to a street segment or corner.',
        origin: 'agent',
      },
      {
        id: 'RT-CLAIMS-FIX',
        name: 'CLAIMS_REPAIR_OF',
        label: 'claims repair of',
        fromTypeId: 'ET-RECORD',
        toTypeId: 'ET-ASSET',
        description: 'Official ticket logs a completed maintenance action on an asset.',
        origin: 'agent',
      },
      {
        id: 'RT-CONTRADICTS',
        name: 'CONTRADICTS',
        label: 'contradicts',
        fromTypeId: 'ET-INCIDENT',
        toTypeId: 'ET-RECORD',
        description: 'Field observation conflicts with an official record or assumption.',
        origin: 'agent',
      },
      {
        id: 'RT-CAUSES',
        name: 'TRIGGERS',
        label: 'triggers',
        fromTypeId: 'ET-ASSET',
        toTypeId: 'ET-INCIDENT',
        description: 'Component defect or condition produces a downstream operational state.',
        origin: 'agent',
      },
    ],
  },
  safety: {
    name: 'Environmental Safety & Perception Lens',
    tagline: 'Prioritizes pedestrian fear cues, ambient storefront lighting, and nocturnal route choice.',
    entityTypes: [
      {
        id: 'ET-ACTOR',
        name: 'PedestrianGroup',
        color: 'teal',
        description: 'Night-shift commuters and neighborhood walkers.',
        examples: 'Resident Lin, Night Pedestrians',
        origin: 'agent',
      },
      {
        id: 'ET-PLACE',
        name: 'StreetEnvironment',
        color: 'lapis',
        description: 'Alleyways and commercial streets with distinct lighting profiles.',
        examples: 'East Alley Junction, South Street',
        origin: 'agent',
      },
      {
        id: 'ET-ASSET',
        name: 'LightSource',
        color: 'amber',
        description: 'Municipal streetlamps and informal storefront illumination.',
        examples: 'Lamp #07, Cafe Storefronts',
        origin: 'agent',
      },
      {
        id: 'ET-INCIDENT',
        name: 'SafetyHazard',
        color: 'crimson',
        description: 'Dark blindspots, wet pavement, and visibility drops.',
        examples: 'Post-Repair Darkness',
        origin: 'agent',
      },
    ],
    relationTypes: [
      {
        id: 'RT-AVOIDS',
        name: 'AVOIDS_HAZARD_AT',
        label: 'avoids hazard at',
        fromTypeId: 'ET-ACTOR',
        toTypeId: 'ET-PLACE',
        description: 'Pedestrian bypasses perceived nighttime hazard zone.',
        origin: 'agent',
      },
      {
        id: 'RT-DETOURS',
        name: 'SEEKS_LIGHT_AT',
        label: 'seeks light at',
        fromTypeId: 'ET-ACTOR',
        toTypeId: 'ET-PLACE',
        description: 'Pedestrian routes toward active storefront spillover.',
        origin: 'agent',
      },
      {
        id: 'RT-LOCATED',
        name: 'ILLUMINATES',
        label: 'positioned at',
        fromTypeId: 'ET-ASSET',
        toTypeId: 'ET-PLACE',
        description: 'Links light infrastructure to its spatial corridor.',
        origin: 'agent',
      },
    ],
  },
  audit: {
    name: 'Municipal Maintenance & Failure Chain Lens',
    tagline: 'Focuses on hardware sub-components, ticket verification gaps, and fault tree diagnostics.',
    entityTypes: [
      {
        id: 'ET-ASSET',
        name: 'GridComponent',
        color: 'amber',
        description: 'Luminaires, internal power units, and wall relay cabinets.',
        examples: 'Lamp #07, Wall Relay Cabinet R-04',
        origin: 'agent',
      },
      {
        id: 'ET-RECORD',
        name: 'AuditTicket',
        color: 'plum',
        description: 'Work orders and daytime bench inspection logs.',
        examples: 'Work Order #WO-612',
        origin: 'agent',
      },
      {
        id: 'ET-INCIDENT',
        name: 'FaultMode',
        color: 'crimson',
        description: 'Unlatched dusk relays and unverified night outages.',
        examples: 'Post-Repair Darkness',
        origin: 'agent',
      },
      {
        id: 'ET-PLACE',
        name: 'ServiceSite',
        color: 'lapis',
        description: 'Indexed municipal maintenance locations.',
        examples: 'East Alley Junction',
        origin: 'agent',
      },
    ],
    relationTypes: [
      {
        id: 'RT-CLAIMS-FIX',
        name: 'LOGS_WORK_ON',
        label: 'logs work on',
        fromTypeId: 'ET-RECORD',
        toTypeId: 'ET-ASSET',
        description: 'Maintenance record logs daytime component replacement.',
        origin: 'agent',
      },
      {
        id: 'RT-CONTRADICTS',
        name: 'INVALIDATES',
        label: 'invalidates',
        fromTypeId: 'ET-INCIDENT',
        toTypeId: 'ET-RECORD',
        description: 'Field failure invalidates ticket closure assumption.',
        origin: 'agent',
      },
      {
        id: 'RT-CAUSES',
        name: 'CAUSES_FAULT',
        label: 'causes fault',
        fromTypeId: 'ET-ASSET',
        toTypeId: 'ET-INCIDENT',
        description: 'Upstream relay defect causes downstream lamp outage.',
        origin: 'agent',
      },
    ],
  },
};

export const INITIAL_MENTIONS: EntityMention[] = [
  {
    id: 'M-01',
    canonicalNodeId: 'node-wo-612',
    canonicalName: 'Work Order #WO-612',
    entityTypeId: 'ET-RECORD',
    sourceId: 'SRC-01',
    sliceId: 'SLC-01',
    anchorId: 'S01-P1',
    locator: 'Page 1 · #WO-612',
    segmentId: 'S01-P1',
    excerpt: 'Ticket #WO-612 closed on June 12: Field crew replaced internal driver power unit',
    confidence: 0.98,
    rationale: 'Explicit municipal ticket identifier with closure date.',
    status: 'verified',
  },
  {
    id: 'M-02',
    canonicalNodeId: 'node-lamp-07',
    canonicalName: 'Lamp #07',
    entityTypeId: 'ET-ASSET',
    sourceId: 'SRC-01',
    sliceId: 'SLC-01',
    anchorId: 'S01-P1',
    locator: 'Page 1 · #WO-612',
    segmentId: 'S01-P1',
    excerpt: 'replaced internal driver power unit on Lamp #07 at East Alley Junction',
    confidence: 0.99,
    rationale: 'Numbered lighting asset appearing across document, audio, photo, and video.',
    status: 'verified',
  },
  {
    id: 'M-02B',
    canonicalNodeId: 'node-east-alley',
    canonicalName: 'East Alley Junction',
    entityTypeId: 'ET-PLACE',
    sourceId: 'SRC-01',
    sliceId: 'SLC-01',
    anchorId: 'S01-P1',
    locator: 'Page 1 · #WO-612',
    segmentId: 'S01-P1',
    excerpt: 'replaced internal driver power unit on Lamp #07 at East Alley Junction',
    confidence: 0.97,
    rationale: 'Work order anchors Lamp #07 maintenance directly to East Alley Junction.',
    status: 'verified',
  },
  {
    id: 'M-03',
    canonicalNodeId: 'node-relay-r04',
    canonicalName: 'Wall Relay Cabinet R-04',
    entityTypeId: 'ET-ASSET',
    sourceId: 'SRC-01',
    sliceId: 'SLC-02',
    anchorId: 'S01-P2',
    locator: 'Page 2 · Footnote',
    segmentId: 'S01-P2',
    excerpt: 'dusk photoresistor trigger on Wall Relay Cabinet R-04 was not tested',
    confidence: 0.92,
    rationale: 'Upstream control cabinet noted as untested in PDF footnote.',
    status: 'suggested',
  },
  {
    id: 'M-04',
    canonicalNodeId: 'node-lin',
    canonicalName: 'Resident Lin',
    entityTypeId: 'ET-ACTOR',
    sourceId: 'SRC-02',
    sliceId: 'SLC-03',
    anchorId: 'S02-T2',
    locator: 'Turn 02 · 21:06',
    segmentId: 'S02-T2',
    excerpt: 'I avoid cutting through there after 9 PM and detour down South Street',
    confidence: 0.97,
    rationale: 'First-person interviewee reporting behavioral route change.',
    status: 'verified',
  },
  {
    id: 'M-05',
    canonicalNodeId: 'node-east-alley',
    canonicalName: 'East Alley Junction',
    entityTypeId: 'ET-PLACE',
    sourceId: 'SRC-02',
    sliceId: 'SLC-03',
    anchorId: 'S02-T2',
    locator: 'Turn 02 · 21:06',
    segmentId: 'S02-T2',
    excerpt: 'Ever since Lamp #07 went dark at East Alley Junction',
    confidence: 0.98,
    rationale: 'Primary corridor node shared across sources.',
    status: 'verified',
  },
  {
    id: 'M-06',
    canonicalNodeId: 'node-south-street',
    canonicalName: 'South Street',
    entityTypeId: 'ET-PLACE',
    sourceId: 'SRC-02',
    sliceId: 'SLC-03',
    anchorId: 'S02-T2',
    locator: 'Turn 02 · 21:06',
    segmentId: 'S02-T2',
    excerpt: 'detour down South Street where the cafe storefronts stay lit',
    confidence: 0.96,
    rationale: 'Alternative lit street corridor chosen during night detours.',
    status: 'verified',
  },
  {
    id: 'M-07',
    canonicalNodeId: 'node-blackout',
    canonicalName: 'Post-Repair Darkness',
    entityTypeId: 'ET-INCIDENT',
    sourceId: 'SRC-03',
    sliceId: 'SLC-05',
    anchorId: 'S03-A1',
    locator: '00:00–00:14',
    segmentId: 'S03-A1',
    excerpt: 'Lamp #07 overhead is completely unlit despite Work Order #WO-612',
    confidence: 0.95,
    rationale: 'Audio timestamp confirms blackout persists 6 days after repair log.',
    status: 'verified',
  },
  {
    id: 'M-07B',
    canonicalNodeId: 'node-blackout',
    canonicalName: 'Post-Repair Darkness',
    entityTypeId: 'ET-INCIDENT',
    sourceId: 'SRC-05',
    sliceId: 'SLC-10',
    anchorId: 'S05-V1',
    locator: '00:00–00:08',
    segmentId: 'S05-V1',
    excerpt: 'Approaching East Alley Junction on foot: zero light cone below Lamp #07 across wet asphalt.',
    confidence: 0.96,
    rationale: 'Handheld night walk-through video confirms persistent blackout beneath Lamp #07.',
    status: 'verified',
  },
  {
    id: 'M-08',
    canonicalNodeId: 'node-relay-r04',
    canonicalName: 'Wall Relay Cabinet R-04',
    entityTypeId: 'ET-ASSET',
    sourceId: 'SRC-03',
    sliceId: 'SLC-06',
    anchorId: 'S03-A2',
    locator: '00:15–00:29',
    segmentId: 'S03-A2',
    excerpt: 'Standing next to Wall Relay Cabinet R-04—you can hear the dusk timer clicking',
    confidence: 0.93,
    rationale: 'Acoustic evidence corroborates PDF footnote about Relay R-04.',
    status: 'suggested',
  },
  {
    id: 'M-09',
    canonicalNodeId: 'node-lamp-07',
    canonicalName: 'Lamp #07',
    entityTypeId: 'ET-ASSET',
    sourceId: 'SRC-04',
    sliceId: 'SLC-07',
    anchorId: 'REG-01',
    locator: 'Box #1 · Lamp #07 Pole',
    regionId: 'REG-01',
    excerpt: 'Visual Region Box #1: Stenciled #07 post standing unlit at night.',
    confidence: 0.97,
    rationale: 'Photographic bounding box confirms unlit luminaire head at #07.',
    status: 'verified',
  },
  {
    id: 'M-09B',
    canonicalNodeId: 'node-south-street',
    canonicalName: 'South Street',
    entityTypeId: 'ET-PLACE',
    sourceId: 'SRC-04',
    sliceId: 'SLC-09',
    anchorId: 'REG-03',
    locator: 'Box #3 · South Street Glow',
    regionId: 'REG-03',
    excerpt: 'Visual Region Box #3: Warm cafe illumination visible down adjacent street.',
    confidence: 0.9,
    rationale: 'Visual evidence of ambient commercial light.',
    status: 'verified',
  },
  {
    id: 'M-09C',
    canonicalNodeId: 'node-lamp-07',
    canonicalName: 'Lamp #07',
    entityTypeId: 'ET-ASSET',
    sourceId: 'SRC-05',
    sliceId: 'SLC-10',
    anchorId: 'S05-V1',
    locator: '00:00–00:08',
    segmentId: 'S05-V1',
    excerpt: 'Zero light cone below Lamp #07 across wet asphalt.',
    confidence: 0.96,
    rationale: 'Night walk-through footage confirms Lamp #07 outage.',
    status: 'verified',
  },
  {
    id: 'M-09D',
    canonicalNodeId: 'node-south-street',
    canonicalName: 'South Street',
    entityTypeId: 'ET-PLACE',
    sourceId: 'SRC-05',
    sliceId: 'SLC-11',
    anchorId: 'S05-V2',
    locator: '00:08–00:18',
    segmentId: 'S05-V2',
    excerpt: 'Three night-shift pedestrians reverse course toward lit South Street.',
    confidence: 0.95,
    rationale: 'Direct video evidence of detour destination.',
    status: 'verified',
  },
];

export const INITIAL_RELATIONS: RelationTriple[] = [
  {
    id: 'REL-01',
    relationTypeId: 'RT-LOCATED',
    fromNodeId: 'node-lamp-07',
    toNodeId: 'node-east-alley',
    sourceIds: ['SRC-01', 'SRC-04', 'SRC-05'],
    sliceIds: ['SLC-01', 'SLC-07', 'SLC-10'],
    evidenceNote: 'Document #WO-612, night photo Box #1, and walk-through video place Lamp #07 at East Alley Junction.',
    confidence: 0.99,
    status: 'verified',
    trustTier: 'routine',
    edgeNature: 'observed',
  },
  {
    id: 'REL-02',
    relationTypeId: 'RT-CLAIMS-FIX',
    fromNodeId: 'node-wo-612',
    toNodeId: 'node-lamp-07',
    sourceIds: ['SRC-01'],
    sliceIds: ['SLC-01'],
    evidenceNote: 'Ticket #WO-612 logs June 12 daytime replacement of internal power unit on Lamp #07.',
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
    sourceIds: ['SRC-02'],
    sliceIds: ['SLC-03'],
    evidenceNote: 'Resident Lin avoids East Alley Junction after 9 PM following the outage.',
    confidence: 0.96,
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
    sliceIds: ['SLC-03', 'SLC-09', 'SLC-11'],
    evidenceNote: 'Resident Lin detours along South Street, corroborated by night photo glow and pedestrian reversal footage.',
    confidence: 0.95,
    status: 'verified',
    trustTier: 'routine',
    edgeNature: 'observed',
  },
  {
    id: 'REL-05',
    relationTypeId: 'RT-CONTRADICTS',
    fromNodeId: 'node-blackout',
    toNodeId: 'node-wo-612',
    sourceIds: ['SRC-03', 'SRC-02', 'SRC-04', 'SRC-05'],
    sliceIds: ['SLC-05', 'SLC-04', 'SLC-07', 'SLC-10'],
    evidenceNote:
      'Interview notes, patrol audio, site photo, and walk-through video prove Lamp #07 remained dark days after #WO-612 closed.',
    confidence: 0.94,
    status: 'suggested',
    trustTier: 'high_stakes',
    edgeNature: 'tension',
    judgmentReason: 'Conflicts with #WO-612 closure log',
  },
  {
    id: 'REL-06',
    relationTypeId: 'RT-CAUSES',
    fromNodeId: 'node-relay-r04',
    toNodeId: 'node-blackout',
    sourceIds: ['SRC-01', 'SRC-03'],
    sliceIds: ['SLC-02', 'SLC-06'],
    evidenceNote:
      'Untested photoresistor in PDF p.2 + clicking dusk relay in Audio (00:15–00:29) pinpoint R-04 as root cause.',
    confidence: 0.91,
    status: 'suggested',
    trustTier: 'high_stakes',
    edgeNature: 'hypothesis',
    judgmentReason: 'Causal leap: PDF note + relay click',
  },
];

export const INITIAL_AGENT_MESSAGES: AgentMessage[] = [
  {
    id: 'MSG-01',
    role: 'agent',
    timestamp: '22:50',
    text: '11 slices curated across Documents, Audio, Photos & Video · 7 entities and 6 links mapped. Ask me anything on this page—I can filter evidence, reframe ontology lenses, highlight graph links, ingest sources, or draft grounded briefs and update the view live.',
    actions: [
      {
        id: 'ACT-1',
        label: 'Focus #WO-612 Tension',
        actionType: 'focus_theme',
        payload: 'contradiction',
      },
      {
        id: 'ACT-2',
        label: 'Open Graph',
        actionType: 'goto_stage',
        payload: 'studio',
      },
    ],
  },
];

export const CASE_04_PROJECT_ID = 'case-04-east-alley';

export const CASE_04_THEMES: ReadonlyArray<ProjectThemeItem> = [
  {
    id: 'case04-theme-contradiction',
    slug: 'contradiction',
    label: 'Repair vs. Darkness',
    takeaway: 'June 12 fix claim vs. June 16–18 night outage',
    description: 'Slices contrasting June 12 ticket closure with June 16–18 night outage evidence.',
    origin: 'seed',
  },
  {
    id: 'case04-theme-mobility',
    slug: 'mobility',
    label: 'Nighttime Detours',
    takeaway: 'Pedestrian avoidance & South Street detours',
    description: 'Slices capturing pedestrian avoidance of East Alley and rerouting onto South Street.',
    origin: 'seed',
  },
  {
    id: 'case04-theme-hardware',
    slug: 'hardware',
    label: 'Relay & Hardware',
    takeaway: 'Lamp #07 & Wall Relay R-04 physical state',
    description: 'Slices isolating Lamp #07 and Wall Relay Cabinet R-04 physical and acoustic state.',
    origin: 'seed',
  },
];

export const CASE_04_INITIAL_NODES: ReadonlyArray<CanonicalNodeMeta> = [
  {
    id: 'node-lin',
    canonicalName: 'Resident Lin',
    primaryTypeId: 'ET-ACTOR',
    layoutX: 150,
    layoutY: 100,
    aliases: ['Lin', 'Commuter Lin'],
    description: 'Evening commuter avoiding East Alley Junction after 21:00 in favor of South Street.',
  },
  {
    id: 'node-east-alley',
    canonicalName: 'East Alley Junction',
    primaryTypeId: 'ET-PLACE',
    layoutX: 470,
    layoutY: 100,
    aliases: ['East Alley', 'East Alley Corner'],
    description: 'Dark pedestrian alleyway intersection beneath Lamp #07.',
  },
  {
    id: 'node-south-street',
    canonicalName: 'South Street',
    primaryTypeId: 'ET-PLACE',
    layoutX: 150,
    layoutY: 315,
    aliases: ['South St', 'South Street Storefronts'],
    description: 'Adjacent commercial street with warm evening cafe storefront lighting.',
  },
  {
    id: 'node-lamp-07',
    canonicalName: 'Lamp #07',
    primaryTypeId: 'ET-ASSET',
    layoutX: 470,
    layoutY: 265,
    aliases: ['Pole #07', 'Luminaire #07'],
    description: 'Numbered municipal streetlamp at East Alley Junction logged under #WO-612.',
  },
  {
    id: 'node-wo-612',
    canonicalName: 'Work Order #WO-612',
    primaryTypeId: 'ET-RECORD',
    layoutX: 790,
    layoutY: 105,
    aliases: ['Ticket #WO-612', '#WO-612'],
    description: 'Municipal maintenance ticket closed June 12 after daytime driver replacement.',
  },
  {
    id: 'node-blackout',
    canonicalName: 'Post-Repair Darkness',
    primaryTypeId: 'ET-INCIDENT',
    layoutX: 790,
    layoutY: 320,
    aliases: ['Nocturnal Outage', 'Night Blackout'],
    description: 'Persistent nighttime blackout under Lamp #07 observed June 16–18 after #WO-612 closure.',
  },
  {
    id: 'node-relay-r04',
    canonicalName: 'Wall Relay Cabinet R-04',
    primaryTypeId: 'ET-ASSET',
    layoutX: 470,
    layoutY: 430,
    aliases: ['Relay Cabinet R-04', 'R-04'],
    description: 'Corner wall electrical junction cabinet housing the dusk photoresistor contactor.',
  },
];

export const CASE_04_LENSES: ReadonlyArray<OntologyLensConfig> = [
  {
    id: 'balanced',
    slug: 'balanced',
    name: ONTOLOGY_LENSES.balanced.name,
    shortLabel: 'Socio-Technical',
    tagline: ONTOLOGY_LENSES.balanced.tagline,
    description: ONTOLOGY_LENSES.balanced.tagline,
    origin: 'seed',
    entityTypes: ONTOLOGY_LENSES.balanced.entityTypes,
    relationTypes: ONTOLOGY_LENSES.balanced.relationTypes,
  },
  {
    id: 'safety',
    slug: 'safety',
    name: ONTOLOGY_LENSES.safety.name,
    shortLabel: 'Safety & Perception',
    tagline: ONTOLOGY_LENSES.safety.tagline,
    description: ONTOLOGY_LENSES.safety.tagline,
    origin: 'seed',
    entityTypes: ONTOLOGY_LENSES.safety.entityTypes,
    relationTypes: ONTOLOGY_LENSES.safety.relationTypes,
  },
  {
    id: 'audit',
    slug: 'audit',
    name: ONTOLOGY_LENSES.audit.name,
    shortLabel: 'Maintenance Chain',
    tagline: ONTOLOGY_LENSES.audit.tagline,
    description: ONTOLOGY_LENSES.audit.tagline,
    origin: 'seed',
    entityTypes: ONTOLOGY_LENSES.audit.entityTypes,
    relationTypes: ONTOLOGY_LENSES.audit.relationTypes,
  },
];

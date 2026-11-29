export type SourceModality = 'pdf' | 'transcript' | 'audio' | 'image';
export type SourcesSubPageId = 'curation' | SourceModality;
export type StageId = 'sources' | 'ontology' | 'labeling' | 'studio';
export type VerificationStatus = 'verified' | 'suggested' | 'rejected';
export type ArtifactKind = 'framework' | 'design' | 'contradictions';
export type OntologyLensId = 'balanced' | 'safety' | 'audit';
export type SliceFocusThemeId = 'all' | 'contradiction' | 'mobility' | 'hardware';

export type EntityColorKey = 'teal' | 'lapis' | 'amber' | 'crimson' | 'plum' | 'forest';

export interface TextSegment {
  id: string;
  locator: string; // e.g. "Page 1 · §2" or "Turn 02" or "00:14–00:27"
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

export interface ProjectSource {
  id: string;
  title: string;
  filename: string;
  modality: SourceModality;
  included: boolean;
  meta: string; // e.g. "2 pages · Municipal Audit" or "00:42 · Field Voice Memo"
  summary: string;
  dateRecorded: string;
  segments?: TextSegment[];
  imageUrl?: string;
  durationSec?: number;
  waveform?: number[];
  regions?: ImageRegion[];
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
  name: string; // e.g. "AVOIDS_AT_NIGHT"
  label: string; // human label e.g. "avoids at night"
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
  locator: string; // segment locator or region ID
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
  evidenceNote: string;
  confidence: number;
  status: VerificationStatus;
}

export interface AgentActionChip {
  id: string;
  label: string;
  actionType:
    | 'apply_lens'
    | 'add_contradicts_rel'
    | 'goto_stage'
    | 'inspect_source'
    | 'generate_artifact'
    | 'approve_high_conf';
  payload: string;
}

export interface AgentMessage {
  id: string;
  role: 'agent' | 'user';
  timestamp: string;
  text: string;
  actions?: AgentActionChip[];
}

export interface DataSlice {
  id: string;
  sourceId: string;
  anchorId: string;
  method: string;
  locator: string;
  headline: string;
  summary: string;
  fields: ReadonlyArray<{ label: string; value: string }>;
  themes: ReadonlyArray<Exclude<SliceFocusThemeId, 'all'>>;
  boundary: string;
  rawQuote?: string;
  highlightSpan?: string;
  audioRangeSec?: [number, number];
  regionId?: string;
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
    label: 'All Slices',
    description: 'Normalized preprocessing slices across PDF, interview transcript, audio, and photo.',
  },
  {
    id: 'contradiction',
    label: 'Repair vs. Darkness',
    description: 'Slices contrasting the June 12 ticket closure with June 16–18 nighttime outage evidence.',
  },
  {
    id: 'mobility',
    label: 'Nighttime Detours',
    description: 'Slices capturing pedestrian avoidance of East Alley and rerouting onto lit South Street.',
  },
  {
    id: 'hardware',
    label: 'Relay & Pole Hardware',
    description: 'Slices isolating Lamp #07 and Wall Relay Cabinet R-04 physical and acoustic state.',
  },
];

export const CASE_DOSSIER_TITLE = 'Case #04 · East Alley Nighttime Mobility and Grid Audit';

export const STAGES: ReadonlyArray<{ id: StageId; step: string; label: string }> = [
  { id: 'sources', step: '01', label: 'Sources' },
  { id: 'ontology', step: '02', label: 'Ontology' },
  { id: 'labeling', step: '03', label: 'Labeling' },
  { id: 'studio', step: '04', label: 'Studio' },
];

export interface ModalityCurationMeta {
  modality: SourceModality;
  tabLabel: string;
  pageTitle: string;
  pipelineLabel: string;
  curationSummary: string;
}

export const MODALITY_ORDER_LIST: ReadonlyArray<SourceModality> = [
  'pdf',
  'transcript',
  'audio',
  'image',
];

export const MODALITY_CURATION_META: Record<SourceModality, ModalityCurationMeta> = {
  pdf: {
    modality: 'pdf',
    tabLabel: 'PDF Logs',
    pageTitle: 'PDF Document Curation',
    pipelineLabel: 'OCR Layout & Footnote Parser',
    curationSummary: 'Extracts structured work-order clauses, tables, and audit footnotes from municipal PDFs.',
  },
  transcript: {
    modality: 'transcript',
    tabLabel: 'Transcripts',
    pageTitle: 'Interview Transcript Curation',
    pipelineLabel: 'Speaker-Turn Diarization',
    curationSummary: 'Segments witness interviews into time-indexed speaker turns with behavioral and route fields.',
  },
  audio: {
    modality: 'audio',
    tabLabel: 'MP3 Audio',
    pageTitle: 'Field Audio & Acoustic Curation',
    pipelineLabel: 'ASR + Acoustic Event Slicer',
    curationSummary: 'Pairs spoken field observations with transient acoustic signatures like unlatched relay clicks.',
  },
  image: {
    modality: 'image',
    tabLabel: 'Site Photos',
    pageTitle: 'Site Photograph Vision Curation',
    pipelineLabel: 'Bounding-Region Vision Cropper',
    curationSummary: 'Isolates street hardware, stenciled poles, and ambient light zones into verifiable image crops.',
  },
};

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
    title: 'Municipal Lighting Maintenance Log',
    filename: 'Municipal_Lighting_Audit_Jun.pdf',
    modality: 'pdf',
    included: true,
    meta: 'PDF · 2 pages · Public Works',
    dateRecorded: 'June 12, 2026',
    summary:
      'Official work-order dispatch and closure log recording power supply replacement on Lamp #07 at East Alley Junction without post-dusk luminance verification.',
    segments: [
      {
        id: 'S01-P1',
        locator: 'Page 1 · Work Order #WO-612',
        text: 'Ticket #WO-612 closed on June 12: Field crew replaced internal driver power unit on Lamp #07 at East Alley Junction at 14:20.',
      },
      {
        id: 'S01-P2',
        locator: 'Page 2 · Audit Footnote',
        text: 'Daytime bench continuity passed; dusk photoresistor trigger on Wall Relay Cabinet R-04 was not tested prior to ticket closure.',
      },
    ],
  },
  {
    id: 'SRC-02',
    title: 'Resident Night-Walk Interview (Lin)',
    filename: 'Interview_Resident_Lin_Transcript.txt',
    modality: 'transcript',
    included: true,
    meta: 'Transcript · 3 turns · Field Interview',
    dateRecorded: 'June 16, 2026',
    summary:
      'First-person interview with commuter Resident Lin describing detouring away from East Alley Junction onto South Street after evening shifts.',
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
    title: 'Night Patrol Voice Memo (June 18)',
    filename: 'Patrol_Walkthrough_Jun18.mp3',
    modality: 'audio',
    included: true,
    meta: 'MP3 Audio · 00:42 · Field Recording',
    dateRecorded: 'June 18, 2026 · 22:15',
    durationSec: 42,
    waveform: [
      22, 38, 64, 52, 75, 44, 30, 58, 84, 92, 67, 48, 35, 62, 79, 88, 54, 41, 69, 95, 73, 50, 36,
      60, 82, 77, 45, 32, 66, 85, 61, 39,
    ],
    summary:
      'On-site voice recording from community safety observer standing beneath Lamp #07 six days after Work Order #WO-612, noting an audible relay click failure.',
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
      {
        id: 'S03-A3',
        locator: '00:30–00:42',
        startTimeSec: 30,
        endTimeSec: 42,
        speaker: 'Field Observer',
        text: 'Three night-shift pedestrians just turned back at the puddle and rerouted toward South Street.',
      },
    ],
  },
  {
    id: 'SRC-04',
    title: 'East Alley Corner Night Photograph',
    filename: 'East_Alley_Corner_Night_07.jpg',
    modality: 'image',
    included: true,
    meta: 'Image · 16:9 · Site Evidence Photo',
    dateRecorded: 'June 18, 2026 · 22:17',
    imageUrl: '/src/assets/images/east_alley_night_lamp_1795848856948.jpg',
    summary:
      'Nighttime documentary photograph showing stenciled pole #07 unlit in foreground, wall-mounted relay box R-04 on brick corner, and warm ambient light down South Street.',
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
        label: 'Box #3 · South Street Storefront Glow',
        x: 58,
        y: 34,
        w: 13,
        h: 22,
        caption: 'Warm cafe & shopfront illumination drawing night foot traffic.',
      },
    ],
  },
];

export const STAGED_PRESET_SOURCES: StagedPresetSource[] = [
  {
    presetId: 'PRESET-IMG-RELAY',
    source: {
      id: 'SRC-05',
      title: 'Daytime Relay Cabinet Inspection Photo',
      filename: 'Relay_Cabinet_R04_Inspection.jpg',
      modality: 'image',
      included: true,
      meta: 'Image · 4:3 · Hardware Inspection',
      dateRecorded: 'June 19, 2026 · 10:40',
      imageUrl: '/src/assets/images/junction_box_inspection_1795848857373.jpg',
      summary:
        'Close-up inspection inside Wall Relay Cabinet R-04 confirming the power driver was tagged REPLACED, while the lower photoresistor contactor remains corroded.',
      regions: [
        {
          id: 'REG-05-1',
          label: 'Box #1 · Replaced Power Driver Tag',
          x: 46,
          y: 35,
          w: 16,
          h: 26,
          caption: 'Yellow REPLACED maintenance tag attached to upper driver unit.',
        },
        {
          id: 'REG-05-2',
          label: 'Box #2 · Corroded Dusk Contactor',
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
        sourceId: 'SRC-05',
        locator: 'Box #2 · Corroded Dusk Contactor',
        regionId: 'REG-05-2',
        excerpt: 'Lower relay terminal block showing unserviced oxidation inside R-04.',
        confidence: 0.94,
        rationale: 'Visual inspection pin matches Relay Cabinet R-04 referenced in PDF & MP3.',
        status: 'suggested',
      },
      {
        id: 'M-11',
        canonicalNodeId: 'node-wo-612',
        canonicalName: 'Work Order #WO-612',
        entityTypeId: 'ET-RECORD',
        sourceId: 'SRC-05',
        locator: 'Box #1 · Replaced Power Driver Tag',
        regionId: 'REG-05-1',
        excerpt: 'Yellow REPLACED tag corroborates June 12 driver swap.',
        confidence: 0.91,
        rationale: 'Physical maintenance tag links directly to Ticket #WO-612.',
        status: 'suggested',
      },
    ],
    relations: [
      {
        id: 'REL-07',
        relationTypeId: 'RT-CAUSES',
        fromNodeId: 'node-relay-r04',
        toNodeId: 'node-blackout',
        sourceIds: ['SRC-05', 'SRC-03'],
        evidenceNote:
          'Unserviced dusk contactor inside R-04 explains why Lamp #07 stays dark at night despite new power unit.',
        confidence: 0.95,
        status: 'suggested',
      },
    ],
    slices: [
      {
        id: 'SLC-11',
        sourceId: 'SRC-05',
        anchorId: 'REG-05-1',
        method: 'Vision Crop',
        locator: 'Region #1',
        headline: 'Yellow REPLACED tag verified on upper power driver',
        summary:
          'Daytime cabinet inspection photo confirms the internal power unit swap logged under #WO-612 took place.',
        fields: [
          { label: 'Component', value: 'Upper driver unit' },
          { label: 'Tag', value: 'REPLACED (June 12)' },
        ],
        themes: ['hardware', 'contradiction'],
        regionId: 'REG-05-1',
        boundary: 'Confirms daytime hardware swap; does not validate downstream night switching.',
        focused: true,
      },
      {
        id: 'SLC-12',
        sourceId: 'SRC-05',
        anchorId: 'REG-05-2',
        method: 'Vision Crop',
        locator: 'Region #2',
        headline: 'Unserviced oxidation on lower dusk contactor block',
        summary:
          'Close-up crop inside Wall Relay Cabinet R-04 reveals heavy oxidation on the lower dusk contactor terminals.',
        fields: [
          { label: 'Component', value: 'R-04 dusk contactor' },
          { label: 'Condition', value: 'Oxidized / unserviced' },
        ],
        themes: ['hardware', 'contradiction'],
        regionId: 'REG-05-2',
        boundary: 'Provides physical root-cause proof matching the June 18 10-second clicking audio.',
        focused: true,
      },
    ],
  },
  {
    presetId: 'PRESET-PDF-SENSOR',
    source: {
      id: 'SRC-06',
      title: 'Pedestrian Footfall Counter Summary',
      filename: 'Footfall_Counter_Log_W24.pdf',
      modality: 'pdf',
      included: true,
      meta: 'PDF · 1 page · Mobility Sensor',
      dateRecorded: 'June 20, 2026',
      summary:
        'Infrared pedestrian counter summary comparing 21:00–24:00 footfall between East Alley Junction (-62%) and South Street (+48%).',
      segments: [
        {
          id: 'S06-P1',
          locator: 'Page 1 · Table 3',
          text: 'Post-21:00 pedestrian passages at East Alley Junction dropped 62% between June 5 and June 19, while South Street evening passages rose 48%.',
        },
      ],
    },
    slices: [
      {
        id: 'SLC-13',
        sourceId: 'SRC-06',
        anchorId: 'S06-P1',
        method: 'OCR Table',
        locator: 'Page 1 · Table 3',
        headline: 'Night footfall dropped 62% in East Alley and rose 48% on South Street',
        summary:
          'Infrared counter log (June 5–19, post-21:00) quantifies corridor-level rerouting from East Alley to South Street.',
        fields: [
          { label: 'East Alley', value: '-62% post-21:00' },
          { label: 'South Street', value: '+48% post-21:00' },
          { label: 'Span', value: 'June 5–19' },
        ],
        themes: ['mobility'],
        rawQuote:
          'Post-21:00 pedestrian passages at East Alley Junction dropped 62% between June 5 and June 19, while South Street evening passages rose 48%.',
        highlightSpan: 'dropped 62% between June 5 and June 19, while South Street evening passages rose 48%',
        boundary: 'Quantifies aggregate corridor shift; does not distinguish individual trip motives.',
        focused: true,
      },
    ],
    mentions: [
      {
        id: 'M-12',
        canonicalNodeId: 'node-east-alley',
        canonicalName: 'East Alley Junction',
        entityTypeId: 'ET-PLACE',
        sourceId: 'SRC-06',
        locator: 'Page 1 · Table 3',
        segmentId: 'S06-P1',
        excerpt: 'Post-21:00 pedestrian passages at East Alley Junction dropped 62%',
        confidence: 0.96,
        rationale: 'Quantitative corridor match with interview and patrol location.',
        status: 'suggested',
      },
    ],
    relations: [
      {
        id: 'REL-08',
        relationTypeId: 'RT-CAUSES',
        fromNodeId: 'node-blackout',
        toNodeId: 'node-south-street',
        sourceIds: ['SRC-06', 'SRC-02'],
        evidenceNote: '62% drop in East Alley night footfall aligns with +48% spillover onto South Street.',
        confidence: 0.89,
        status: 'suggested',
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
    headline: 'Daytime power driver replacement logged on Lamp #07',
    summary:
      'Public Works closed Ticket #WO-612 on June 12 at 14:20 after replacing the internal driver unit on Lamp #07.',
    fields: [
      { label: 'Asset', value: 'Lamp #07' },
      { label: 'Logged', value: 'June 12 · 14:20' },
      { label: 'Action', value: 'Driver unit swap' },
    ],
    themes: ['contradiction', 'hardware'],
    rawQuote:
      'Ticket #WO-612 closed on June 12: Field crew replaced internal driver power unit on Lamp #07 at East Alley Junction at 14:20.',
    highlightSpan: 'replaced internal driver power unit on Lamp #07',
    boundary: 'Establishes daytime component replacement and ticket closure; does not verify nighttime illumination.',
    focused: true,
  },
  {
    id: 'SLC-02',
    sourceId: 'SRC-01',
    anchorId: 'S01-P2',
    method: 'OCR Footnote',
    locator: 'Page 2 · Audit Note',
    headline: 'Dusk photoresistor trigger left untested before closure',
    summary:
      'Audit footnote notes that Wall Relay Cabinet R-04 dusk switching was skipped during the daytime bench check.',
    fields: [
      { label: 'Component', value: 'Relay Cabinet R-04' },
      { label: 'Check', value: 'Daytime continuity only' },
      { label: 'Gap', value: 'Dusk trigger untested' },
    ],
    themes: ['contradiction', 'hardware'],
    rawQuote:
      'Daytime bench continuity passed; dusk photoresistor trigger on Wall Relay Cabinet R-04 was not tested prior to ticket closure.',
    highlightSpan: 'dusk photoresistor trigger on Wall Relay Cabinet R-04 was not tested',
    boundary: 'Documents a procedural verification omission on June 12; does not alone confirm hardware failure.',
    focused: true,
  },
  {
    id: 'SLC-03',
    sourceId: 'SRC-02',
    anchorId: 'S02-T2',
    method: 'Speaker Turn',
    locator: 'Turn 02 · 21:06',
    headline: 'Commuter detours from dark East Alley onto lit South Street',
    summary:
      'Resident Lin avoids East Alley Junction after 21:00 following the Lamp #07 outage, rerouting down cafe-lit South Street.',
    fields: [
      { label: 'Speaker', value: 'Resident Lin' },
      { label: 'Window', value: 'After 21:00' },
      { label: 'Route Shift', value: 'East Alley → South Street' },
    ],
    themes: ['mobility'],
    rawQuote:
      'Ever since Lamp #07 went dark at East Alley Junction, I avoid cutting through there after 9 PM and detour down South Street where the cafe storefronts stay lit.',
    highlightSpan: 'avoid cutting through there after 9 PM and detour down South Street',
    boundary: 'Captures one commuter’s habitual route change; does not measure neighborhood-wide volume.',
    focused: true,
  },
  {
    id: 'SLC-04',
    sourceId: 'SRC-02',
    anchorId: 'S02-T3',
    method: 'Speaker Turn',
    locator: 'Turn 03 · 21:08',
    headline: 'Corner reported pitch black four days after city repair claim',
    summary:
      'Resident Lin reports East Alley Junction was still completely dark on Tuesday night (June 16), four days after #WO-612 closed.',
    fields: [
      { label: 'Observed', value: 'June 16 · Night' },
      { label: 'Location', value: 'East Alley Junction' },
      { label: 'Condition', value: 'Pitch black' },
    ],
    themes: ['contradiction', 'mobility'],
    rawQuote:
      'Even this Tuesday night—four days after the city said they fixed it—that corner was still pitch black.',
    highlightSpan: 'four days after the city said they fixed it—that corner was still pitch black',
    boundary: 'Witness report contradicting post-June 12 recovery; does not identify electrical root cause.',
    focused: true,
  },
  {
    id: 'SLC-05',
    sourceId: 'SRC-03',
    anchorId: 'S03-A1',
    method: 'ASR + Audio',
    locator: '00:00–00:14',
    headline: 'On-site patrol verifies Lamp #07 unlit six days post-repair',
    summary:
      'Field recording on June 18 at 22:15 confirms Lamp #07 overhead remains dark despite closed Work Order #WO-612.',
    fields: [
      { label: 'Observed', value: 'June 18 · 22:15' },
      { label: 'Asset', value: 'Lamp #07' },
      { label: 'Clip', value: '00:00–00:14 (14s)' },
    ],
    themes: ['contradiction'],
    audioRangeSec: [0, 14],
    rawQuote:
      'June 18, 10:15 PM at East Alley Junction. Rain just stopped; Lamp #07 overhead is completely unlit despite Work Order #WO-612.',
    highlightSpan: 'Lamp #07 overhead is completely unlit despite Work Order #WO-612',
    boundary: 'Timestamped field verification of nocturnal blackout six days after logged repair.',
    focused: true,
  },
  {
    id: 'SLC-06',
    sourceId: 'SRC-03',
    anchorId: 'S03-A2',
    method: 'ASR + Acoustic',
    locator: '00:15–00:29',
    headline: 'Audible 10-second dusk relay click failing to latch power',
    summary:
      'Standing beside Wall Relay Cabinet R-04, patrol audio captures a recurring 10-second dusk timer click that fails to latch.',
    fields: [
      { label: 'Component', value: 'Relay Cabinet R-04' },
      { label: 'Acoustic Event', value: '0.1 Hz unlatched click' },
      { label: 'Clip', value: '00:15–00:29 (14s)' },
    ],
    themes: ['contradiction', 'hardware'],
    audioRangeSec: [15, 29],
    rawQuote:
      'Standing next to Wall Relay Cabinet R-04—you can hear the dusk timer clicking every ten seconds, failing to latch power to the pole.',
    highlightSpan: 'dusk timer clicking every ten seconds, failing to latch power',
    boundary: 'Isolates active nighttime switching fault at R-04; interior terminal wear requires visual opening.',
    focused: true,
  },
  {
    id: 'SLC-07',
    sourceId: 'SRC-03',
    anchorId: 'S03-A3',
    method: 'ASR + Audio',
    locator: '00:30–00:42',
    headline: 'Three night-shift pedestrians turn back toward South Street',
    summary:
      'Field observer logs three pedestrians reversing at the dark alley corner and detouring toward South Street.',
    fields: [
      { label: 'Observed Count', value: '3 pedestrians' },
      { label: 'Clip', value: '00:30–00:42 (12s)' },
      { label: 'Behavior', value: 'Turned back → South Street' },
    ],
    themes: ['mobility'],
    audioRangeSec: [30, 42],
    rawQuote:
      'Three night-shift pedestrians just turned back at the puddle and rerouted toward South Street.',
    highlightSpan: 'turned back at the puddle and rerouted toward South Street',
    boundary: 'Independent behavioral corroboration of night detours within a short 12-second window.',
    focused: true,
  },
  {
    id: 'SLC-08',
    sourceId: 'SRC-04',
    anchorId: 'REG-01',
    method: 'Vision Crop',
    locator: 'Region #1',
    headline: 'Unlit stenciled #07 luminaire above wet alley asphalt',
    summary:
      'Night photograph bounding region #1 isolates pole #07 with zero downward light cone on June 18 at 22:17.',
    fields: [
      { label: 'Asset', value: 'Lamp #07 Pole' },
      { label: 'State', value: 'Unlit luminaire' },
      { label: 'Region', value: 'x:25% y:12%' },
    ],
    themes: ['contradiction', 'hardware'],
    regionId: 'REG-01',
    boundary: 'Photographic proof matching pole stencil #07 to nocturnal blackout.',
    focused: true,
  },
  {
    id: 'SLC-09',
    sourceId: 'SRC-04',
    anchorId: 'REG-02',
    method: 'Vision Crop',
    locator: 'Region #2',
    headline: 'Corner-mounted Wall Relay Cabinet R-04 beside dark pole',
    summary:
      'Night photograph bounding region #2 anchors weatherproof cabinet R-04 on the brick corner wall adjacent to Lamp #07.',
    fields: [
      { label: 'Component', value: 'Relay Cabinet R-04' },
      { label: 'Placement', value: 'Brick corner wall' },
      { label: 'Region', value: 'x:38% y:36%' },
    ],
    themes: ['hardware'],
    regionId: 'REG-02',
    boundary: 'Establishes physical proximity between R-04 and Lamp #07; cabinet door is closed.',
    focused: true,
  },
  {
    id: 'SLC-10',
    sourceId: 'SRC-04',
    anchorId: 'REG-03',
    method: 'Vision Crop',
    locator: 'Region #3',
    headline: 'Warm commercial storefront light along South Street',
    summary:
      'Night photograph bounding region #3 captures continuous ambient shopfront illumination along South Street.',
    fields: [
      { label: 'Corridor', value: 'South Street' },
      { label: 'Illumination', value: 'Storefront spillover' },
      { label: 'Region', value: 'x:58% y:34%' },
    ],
    themes: ['mobility'],
    regionId: 'REG-03',
    boundary: 'Visual confirmation of ambient lighting pull factor described in commuter interview.',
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
        examples: 'Post-Repair Darkness, Relay Latch Failure',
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
    locator: 'Page 1 · Work Order #WO-612',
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
    locator: 'Page 1 · Work Order #WO-612',
    segmentId: 'S01-P1',
    excerpt: 'replaced internal driver power unit on Lamp #07 at East Alley Junction',
    confidence: 0.99,
    rationale: 'Numbered lighting asset appearing across PDF, interview, audio, and photo.',
    status: 'verified',
  },
  {
    id: 'M-03',
    canonicalNodeId: 'node-relay-r04',
    canonicalName: 'Wall Relay Cabinet R-04',
    entityTypeId: 'ET-ASSET',
    sourceId: 'SRC-01',
    locator: 'Page 2 · Audit Footnote',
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
    locator: 'Turn 02 · 21:06',
    segmentId: 'S02-T2',
    excerpt: 'Ever since Lamp #07 went dark at East Alley Junction',
    confidence: 0.98,
    rationale: 'Primary corridor node shared across all four sources.',
    status: 'verified',
  },
  {
    id: 'M-06',
    canonicalNodeId: 'node-south-street',
    canonicalName: 'South Street',
    entityTypeId: 'ET-PLACE',
    sourceId: 'SRC-02',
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
    locator: '00:00–00:14',
    segmentId: 'S03-A1',
    excerpt: 'June 18, 10:15 PM... Lamp #07 overhead is completely unlit despite Work Order #WO-612',
    confidence: 0.95,
    rationale: 'Audio timestamp confirms blackout persists 6 days after repair log.',
    status: 'verified',
  },
  {
    id: 'M-08',
    canonicalNodeId: 'node-relay-r04',
    canonicalName: 'Wall Relay Cabinet R-04',
    entityTypeId: 'ET-ASSET',
    sourceId: 'SRC-03',
    locator: '00:15–00:29',
    segmentId: 'S03-A2',
    excerpt: 'Standing next to Wall Relay Cabinet R-04—you can hear the dusk timer clicking',
    confidence: 0.93,
    rationale: 'Acoustic evidence in MP3 corroborates PDF footnote about Relay R-04.',
    status: 'suggested',
  },
  {
    id: 'M-09',
    canonicalNodeId: 'node-lamp-07',
    canonicalName: 'Lamp #07',
    entityTypeId: 'ET-ASSET',
    sourceId: 'SRC-04',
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
    locator: 'Box #3 · South Street Storefront Glow',
    regionId: 'REG-03',
    excerpt: 'Visual Region Box #3: Warm cafe illumination visible down adjacent street.',
    confidence: 0.9,
    rationale: 'Visual evidence of ambient commercial light described in Resident Lin interview.',
    status: 'suggested',
  },
];

export const INITIAL_RELATIONS: RelationTriple[] = [
  {
    id: 'REL-01',
    relationTypeId: 'RT-LOCATED',
    fromNodeId: 'node-lamp-07',
    toNodeId: 'node-east-alley',
    sourceIds: ['SRC-01', 'SRC-04'],
    evidenceNote: 'PDF Work Order #WO-612 and night photo Box #1 place Lamp #07 at East Alley Junction.',
    confidence: 0.99,
    status: 'verified',
  },
  {
    id: 'REL-02',
    relationTypeId: 'RT-CLAIMS-FIX',
    fromNodeId: 'node-wo-612',
    toNodeId: 'node-lamp-07',
    sourceIds: ['SRC-01'],
    evidenceNote: 'Ticket #WO-612 logs June 12 daytime replacement of internal power unit on Lamp #07.',
    confidence: 0.98,
    status: 'verified',
  },
  {
    id: 'REL-03',
    relationTypeId: 'RT-AVOIDS',
    fromNodeId: 'node-lin',
    toNodeId: 'node-east-alley',
    sourceIds: ['SRC-02'],
    evidenceNote: 'Resident Lin states avoiding East Alley Junction after 9 PM following the outage.',
    confidence: 0.96,
    status: 'verified',
  },
  {
    id: 'REL-04',
    relationTypeId: 'RT-DETOURS',
    fromNodeId: 'node-lin',
    toNodeId: 'node-south-street',
    sourceIds: ['SRC-02', 'SRC-04'],
    evidenceNote: 'Resident Lin detours along South Street where commercial storefronts provide light.',
    confidence: 0.95,
    status: 'verified',
  },
  {
    id: 'REL-05',
    relationTypeId: 'RT-CONTRADICTS',
    fromNodeId: 'node-blackout',
    toNodeId: 'node-wo-612',
    sourceIds: ['SRC-03', 'SRC-02', 'SRC-04'],
    evidenceNote:
      'June 16 interview and June 18 MP3/photo prove Lamp #07 remained dark days after #WO-612 closed.',
    confidence: 0.94,
    status: 'suggested',
  },
  {
    id: 'REL-06',
    relationTypeId: 'RT-CAUSES',
    fromNodeId: 'node-relay-r04',
    toNodeId: 'node-blackout',
    sourceIds: ['SRC-01', 'SRC-03'],
    evidenceNote:
      'Untested photoresistor in PDF p.2 + clicking dusk relay in MP3 (00:15–00:29) pinpoint R-04 as root cause.',
    confidence: 0.91,
    status: 'suggested',
  },
];

export const INITIAL_AGENT_MESSAGES: AgentMessage[] = [
  {
    id: 'MSG-01',
    role: 'agent',
    timestamp: '22:50',
    text: 'I scanned your 4 multimodal sources (1 PDF log, 1 interview transcript, 1 MP3 patrol memo, and 1 night photo). Notice a key detective lead: Ticket #WO-612 claims Lamp #07 was fixed June 12, yet both the June 16 transcript and June 18 MP3/photo show the alley is still dark.',
    actions: [
      {
        id: 'ACT-1',
        label: 'Inspect MP3 Relay Clue (00:15)',
        actionType: 'inspect_source',
        payload: 'SRC-03',
      },
      {
        id: 'ACT-2',
        label: 'Review 3 Pending NER/REL Clues',
        actionType: 'goto_stage',
        payload: 'labeling',
      },
    ],
  },
];

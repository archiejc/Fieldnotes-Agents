import { isVerifiedRelayCause } from './agentService';
import { case04TemplateId } from './case04Ids';
import {
  CASE_04_INITIAL_NODES,
  CASE_04_LENSES,
  CASE_04_PROJECT_ID,
  CASE_04_THEMES,
  CASE_DOSSIER_TITLE,
  INITIAL_AGENT_MESSAGES,
  INITIAL_MENTIONS,
  INITIAL_RELATIONS,
  INITIAL_SLICES,
  INITIAL_SOURCES,
  STAGED_PRESET_SOURCES,
  type CanonicalNodeRecord,
  type DataSlice,
  type DeliverableKind,
  type EntityMention,
  type GeneratedArtifact,
  type ImageRegion,
  type OntologyEntityType,
  type OntologyRelationType,
  type ProjectLensItem,
  type ProjectSource,
  type ProjectThemeItem,
  type RelationTriple,
  type SourceSegment,
  type StagedPresetSource,
  type VideoKeyframe,
} from './data';
import {
  createInitialStudioState,
  deriveKnowledgeGraph,
  formatArtifactAsMarkdown,
  generateArtifactFromKG,
  type StudioState,
} from './workspace';
import type { AppLocale } from './i18n';

export const CASE_04_EN_PROJECT_TITLE =
  'Case #04 · East Alley Nighttime Mobility & Lighting Audit';

export const CASE_04_EN_PROJECT_DESCRIPTION =
  'FieldNotes · Case #04: East Alley nighttime pedestrian detours, unlit Streetlamp #07, and R-04 relay cabinet fault audit.';

function slugifySignal(label: string): string {
  return `sig-${label
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-|-$/g, '')}`;
}

export const CASE_04_SIGNAL_PAIRS: ReadonlyArray<{ zh: string; en: string }> = [
  { zh: '工单 #WO-612', en: 'Work Order #WO-612' },
  { zh: '#07 号路灯', en: 'Streetlamp #07' },
  { zh: '东巷路口', en: 'East Alley Corner' },
  { zh: 'R-04 继电箱', en: 'R-04 Relay Cabinet' },
  { zh: '未做夜间复检', en: 'Skipped Night Re-Test' },
  { zh: '居民林女士', en: 'Resident Ms. Lin' },
  { zh: '修后夜间未亮', en: 'Post-Repair Night Blackout' },
  { zh: '南街', en: 'South Street' },
  { zh: '夜间绕行', en: 'Nighttime Detour' },
  { zh: '继电器咔嗒异响', en: 'Relay Click Fault' },
  { zh: '商铺溢光', en: 'Shopfront Spill Light' },
  { zh: '夜间客流变化', en: 'Night Footfall Shift' },
];

const SIGNAL_ZH_TO_EN = new Map<string, string>(
  CASE_04_SIGNAL_PAIRS.map((p) => [p.zh, p.en]),
);
const SIGNAL_EN_TO_ZH = new Map<string, string>(
  CASE_04_SIGNAL_PAIRS.map((p) => [p.en, p.zh]),
);
const SIGNAL_SLUG_ZH_TO_EN = new Map<string, string>(
  CASE_04_SIGNAL_PAIRS.map((p) => [slugifySignal(p.zh), slugifySignal(p.en)]),
);
const SIGNAL_SLUG_EN_TO_ZH = new Map<string, string>(
  CASE_04_SIGNAL_PAIRS.map((p) => [slugifySignal(p.en), slugifySignal(p.zh)]),
);

export function toCanonicalCase04SignalId(
  signalId: string | null | undefined,
): string | null | undefined {
  if (!signalId) return signalId;
  return (
    SIGNAL_SLUG_EN_TO_ZH.get(signalId) ??
    SIGNAL_EN_TO_ZH.get(signalId) ??
    signalId
  );
}

export function toLocalizedCase04SignalId(
  signalId: string | null | undefined,
  locale: AppLocale,
): string | null | undefined {
  if (!signalId || locale === 'zh') return signalId;
  return (
    SIGNAL_SLUG_ZH_TO_EN.get(signalId) ??
    SIGNAL_ZH_TO_EN.get(signalId) ??
    signalId
  );
}

export const CASE_04_EN_THEMES: ReadonlyArray<ProjectThemeItem> = [
  {
    id: 'theme-contradiction',
    slug: 'contradiction',
    label: 'Repair vs. Night Blackout',
    takeaway:
      'Work Order #WO-612 logged a June 12 daytime repair closure, yet June 16–18 field observations confirm persistent nighttime darkness.',
    description:
      'Contrasts the June 12 daytime #WO-612 closure log against June 16–18 field evidence showing Streetlamp #07 still unlit after dusk',
    origin: 'seed',
  },
  {
    id: 'theme-mobility',
    slug: 'mobility',
    label: 'Nighttime Detour Routes',
    takeaway:
      'Residents avoid East Alley Corner after 21:00, diverting nighttime foot traffic onto shop-lit South Street.',
    description:
      'Tracks pedestrian avoidance of East Alley after 21:00 and detour spillover onto the brighter South Street commercial corridor',
    origin: 'seed',
  },
  {
    id: 'theme-hardware',
    slug: 'hardware',
    label: 'Relay & Hardware Faults',
    takeaway:
      'The R-04 dusk-control relay clicks intermittently without latching; daytime repair skipped post-sunset load verification.',
    description:
      'Examines power supply, dusk-relay switching, and acoustic fault diagnostics across Streetlamp #07 and R-04 Relay Cabinet',
    origin: 'seed',
  },
];

const CASE_04_EN_SOURCES_MAP: Record<
  string,
  {
    title: string;
    meta: string;
    summary: string;
    segments?: Record<string, Pick<SourceSegment, 'locator' | 'speaker' | 'text'>>;
    regions?: Record<string, Pick<ImageRegion, 'label' | 'caption'>>;
    keyframes?: Record<string, Pick<VideoKeyframe, 'locator' | 'caption'>>;
  }
> = {
  'SRC-01': {
    title: 'Municipal Lighting Repair Log PDF',
    meta: 'PDF · 4 pages · Jun 12',
    summary:
      'Work Order #WO-612 records replacing Streetlamp #07 internal driver at 14:20 on June 12 and closing the ticket, while Footnote B notes no post-sunset load re-test was performed.',
    segments: {
      'SEG-01': {
        locator: 'Page 2 · Work Order #WO-612',
        text: 'Work Order #WO-612 (Closed Jun 12, 14:20): Crew replaced the internal LED driver inside Streetlamp #07 at East Alley Corner; daytime bench continuity check passed.',
      },
      'SEG-02': {
        locator: 'Page 2 · Footnote B',
        text: 'Photocell switching unit (R-04 Wall Relay Cabinet) fell within the daytime inspection window; nighttime load latch verification was not executed.',
      },
    },
  },
  'SRC-02': {
    title: 'Resident Ms. Lin Night Mobility Interview',
    meta: 'TXT · Transcript · Jun 16',
    summary:
      'Resident Ms. Lin reports that despite the municipal repair record, East Alley Corner remains pitch dark after 21:00, forcing pedestrians to detour via South Street.',
    segments: {
      'SEG-03': {
        locator: '00:18 · Interview',
        speaker: 'Resident Ms. Lin',
        text: 'They said Streetlamp #07 was fixed last Thursday, yet the moment it passes 9 PM, East Alley Corner is still pitch black.',
      },
      'SEG-04': {
        locator: '01:04 · Interview',
        speaker: 'Resident Ms. Lin',
        text: 'Coming home from my evening shift, I dare not walk through East Alley anymore—everyone detours along South Street where shopfront lights illuminate the sidewalk.',
      },
    },
  },
  'SRC-03': {
    title: 'East Alley Night Patrol Audio',
    meta: 'MP3 · 00:46 · Jun 18 22:15',
    summary:
      'On-site audio at 22:15 confirms Streetlamp #07 is completely dark and captures R-04 Relay Cabinet emitting an unlatched mechanical click every 10 seconds.',
    segments: {
      'SEG-05': {
        locator: '00:02–00:14',
        speaker: 'Field Researcher',
        text: 'It is June 18 at 22:15 at East Alley Corner. Work Order #WO-612 marked this repaired six days ago, yet Streetlamp #07 is completely unlit right now.',
      },
      'SEG-06': {
        locator: '00:15–00:29',
        speaker: 'Field Researcher',
        text: 'Standing beside the wall-mounted R-04 Relay Cabinet, there is a steady click roughly every ten seconds—the dusk contactor keeps trying to latch and failing.',
      },
      'SEG-07': {
        locator: '00:31–00:44',
        speaker: 'Field Researcher',
        text: 'Two residents pushing a stroller stopped right at the dark East Alley corner, turned around, and detoured toward brighter South Street.',
      },
    },
  },
  'SRC-04': {
    title: 'East Alley Corner Night Field Photo',
    meta: 'JPG · 22:17 · Jun 18',
    summary:
      'Wide-angle night photo showing the unlit Streetlamp #07 luminaire, the R-04 Relay Cabinet position, and sharp luminance contrast between dark East Alley and shop-lit South Street.',
    regions: {
      'REG-01': {
        label: 'Box #1 · Unlit Streetlamp #07 Head',
        caption:
          'Measured at 22:17 on June 18: Streetlamp #07 shows zero light output (1.8 lux at pavement level).',
      },
      'REG-02': {
        label: 'Box #2 · R-04 Wall Relay Cabinet',
        caption:
          'R-04 Relay Cabinet mounted on the East Alley brick corner with an amber indicator above the enclosure.',
      },
      'REG-03': {
        label: 'Box #3 · South Street Shopfront Spill-Light Corridor',
        caption:
          'Convenience store and retail spill light along South Street creates a bright walkway drawing nighttime detours.',
      },
    },
  },
  'SRC-05': {
    title: 'East Alley Dusk-to-Night Walk Video',
    meta: 'MP4 · 00:38 · Jun 18 21:30',
    summary:
      'Handheld night walk clip capturing Streetlamp #07 completely dark and three commuters stopping at the dark boundary before turning toward South Street.',
    keyframes: {
      'KF-01': {
        locator: '00:06 · Frame A',
        caption:
          'Approaching East Alley Corner: Streetlamp #07 remains dark and sidewalk illuminance drops below 2 lux.',
      },
      'KF-02': {
        locator: '00:19 · Frame B',
        caption:
          'Three pedestrians pause at the edge of the dark alley mouth and turn back from the unlit segment.',
      },
      'KF-03': {
        locator: '00:31 · Frame C',
        caption:
          'Camera pans right to South Street: storefront spill light illuminates the sidewalk as the three commuters join the flow.',
      },
    },
    segments: {
      'SEG-V1': {
        locator: '00:04–00:16',
        speaker: 'Field Narration',
        text: 'Entering East Alley Corner at 21:30—Streetlamp #07 overhead is completely dark and curb steps are barely visible.',
      },
      'SEG-V2': {
        locator: '00:17–00:35',
        speaker: 'Field Narration',
        text: 'Three evening commuters reached the dark boundary, immediately turned back, and diverted onto well-lit South Street.',
      },
    },
  },
  'SRC-06': {
    title: 'R-04 Relay Cabinet Daytime Interior Photo',
    meta: 'JPG · 10:05 · Jun 19',
    summary:
      'Open-enclosure inspection photo confirms severe oxidation and pitting on dusk contactor #3 inside R-04, severing nighttime power to Streetlamp #07.',
    regions: {
      'REG-04': {
        label: 'Box #1 · Oxidized Dusk Contactor #3 in R-04',
        caption:
          'Copper contacts on photocell contactor #3 inside R-04 are blackened and pitted, clicking without completing nighttime latch.',
      },
      'REG-05': {
        label: 'Box #2 · Branch #4 Terminal Block to Streetlamp #07',
        caption:
          'Circuit label confirms Branch #4 directly feeds Streetlamp #07 at East Alley Corner.',
      },
    },
  },
  'SRC-07': {
    title: 'Night Infrared Footfall Counter Report PDF',
    meta: 'PDF · 2 pages · Jun 14–19',
    summary:
      'Infrared pedestrian counter logs show post-21:00 East Alley footfall down 62% while South Street commercial footfall rose 48%.',
    segments: {
      'SEG-08': {
        locator: 'Page 1 · Table 1',
        text: 'Table 1 (Jun 14–19, 21:00–24:00): Nighttime pedestrian crossings at East Alley Corner dropped 62% vs. baseline; South Street commercial corridor rose 48% over the same window.',
      },
    },
  },
};

const CASE_04_EN_SLICES_MAP: Record<
  string,
  Pick<
    DataSlice,
    'locator' | 'headline' | 'summary' | 'fields' | 'boundary' | 'rawQuote' | 'highlightSpan'
  >
> = {
  'SLC-01': {
    locator: 'Page 2 · Work Order #WO-612',
    headline: 'Work Order #WO-612 logged June 12 driver replacement on Streetlamp #07 as closed',
    summary:
      'Municipal log records crew replacing the internal driver on Streetlamp #07 at 14:20 and closing the ticket after a daytime bench continuity test.',
    fields: [
      { label: 'Ticket ID', value: '#WO-612 (Closed)' },
      { label: 'Test Condition', value: 'Daytime bench test only' },
    ],
    boundary:
      'Covers administrative ticket closure only; contains no post-sunset illuminance or field verification data.',
    rawQuote:
      'Work Order #WO-612 (Closed Jun 12, 14:20): Crew replaced the internal LED driver inside Streetlamp #07 at East Alley Corner; daytime bench continuity check passed.',
    highlightSpan: 'Closed Jun 12, 14:20',
  },
  'SLC-02': {
    locator: 'Page 2 · Footnote B',
    headline: 'Daytime maintenance skipped nighttime load verification on R-04 Relay Cabinet',
    summary:
      'Footnote B explicitly notes that because inspection occurred during daytime hours, dusk-switching cabinet R-04 never underwent nighttime latch testing.',
    fields: [
      { label: 'Unchecked Unit', value: 'R-04 Dusk Relay Cabinet' },
      { label: 'Audit Gap', value: 'No nighttime load latch test' },
    ],
    boundary:
      'Reveals a procedural verification gap during daytime sign-off without proving physical damage inside R-04 on its own.',
    rawQuote:
      'Photocell switching unit (R-04 Wall Relay Cabinet) fell within the daytime inspection window; nighttime load latch verification was not executed.',
    highlightSpan: 'nighttime load latch verification was not executed',
  },
  'SLC-03': {
    locator: '00:18 · Interview',
    headline: 'Resident Ms. Lin reports Streetlamp #07 stays dark every night after 21:00 post-repair',
    summary:
      'Four days after municipal sign-off, resident testimony confirms East Alley Corner goes completely dark past 21:00, providing lived counter-evidence.',
    fields: [
      { label: 'Interviewee', value: 'Resident Ms. Lin' },
      { label: 'Outage Window', value: 'Nightly after 21:00' },
    ],
    boundary:
      'Single-resident interview testimony requiring triangulation with on-site instrumentation or audiovisual capture.',
    rawQuote:
      'They said Streetlamp #07 was fixed last Thursday, yet the moment it passes 9 PM, East Alley Corner is still pitch black.',
    highlightSpan: 'the moment it passes 9 PM, East Alley Corner is still pitch black',
  },
  'SLC-04': {
    locator: '01:04 · Interview',
    headline: 'Nighttime walkers abandon dark East Alley in favor of shop-lit South Street',
    summary:
      'Ms. Lin describes neighbors routinely avoiding unlit East Alley at night and relying on South Street storefront spill light to walk home safely.',
    fields: [
      { label: 'Behavior Pattern', value: 'Active nighttime detour' },
      { label: 'Alternate Route', value: 'South Street commercial block' },
    ],
    boundary:
      'Captures clear individual and neighborhood avoidance behavior without corridor-wide pedestrian counts.',
    rawQuote:
      'Coming home from my evening shift, I dare not walk through East Alley anymore—everyone detours along South Street where shopfront lights illuminate the sidewalk.',
    highlightSpan: 'everyone detours along South Street where shopfront lights illuminate the sidewalk',
  },
  'SLC-05': {
    locator: '00:02–00:14',
    headline: 'June 18 22:15 patrol audio confirms Streetlamp #07 remains completely unlit',
    summary:
      'Timestamped field patrol recording verifies that six days after #WO-612 closed, Streetlamp #07 in East Alley is still dark at night.',
    fields: [
      { label: 'Audio Window', value: '00:02–00:14 (Jun 18, 22:15)' },
      { label: 'Verification', value: 'Directly contradicts #WO-612 closure' },
    ],
    boundary:
      'Confirms the 22:15 blackout state on site, though this clip alone does not isolate the upstream hardware component.',
    rawQuote:
      'It is June 18 at 22:15 at East Alley Corner. Work Order #WO-612 marked this repaired six days ago, yet Streetlamp #07 is completely unlit right now.',
  },
  'SLC-06': {
    locator: '00:15–00:29',
    headline: 'R-04 Relay Cabinet clicks every 10 seconds without latching closed',
    summary:
      'Patrol audio captures a steady ~0.1 Hz mechanical click from wall-mounted R-04, pointing to repeated dusk-contactor latch failure.',
    fields: [
      { label: 'Acoustic Event', value: '0.1 Hz unlatched relay clicking' },
      { label: 'Suspected Root Cause', value: 'R-04 dusk contactor failing to latch' },
    ],
    boundary:
      'Acoustic signature strongly implicates the photocell contactor, pending open-cabinet visual confirmation.',
    rawQuote:
      'Standing beside the wall-mounted R-04 Relay Cabinet, there is a steady click roughly every ten seconds—the dusk contactor keeps trying to latch and failing.',
  },
  'SLC-07': {
    locator: '00:31–00:44',
    headline: 'Field patrol witnesses residents with stroller turn back at East Alley toward South Street',
    summary:
      'Real-time audio logs two residents with a stroller halting at the dark East Alley corner and rerouting onto brighter South Street.',
    fields: [
      { label: 'Field Observation', value: '2 residents with stroller turn back' },
      { label: 'Diversion Target', value: 'Brighter South Street corridor' },
    ],
    boundary:
      'Direct behavioral observation from a single patrol night; does not measure full-week footfall volume.',
    rawQuote:
      'Two residents pushing a stroller stopped right at the dark East Alley corner, turned around, and detoured toward brighter South Street.',
  },
  'SLC-08': {
    locator: 'Box #1 · Unlit Streetlamp #07',
    headline: 'Night photo captures zero light output from Streetlamp #07 at 1.8 lux pavement level',
    summary:
      'June 18 22:17 field photograph shows the luminaire completely dark, visually refuting the June 12 repair closure.',
    fields: [
      { label: 'Image Region', value: 'Box #1 (Streetlamp #07 head)' },
      { label: 'Measured Lux', value: '1.8 lux (below night safety threshold)' },
    ],
    boundary:
      'Freezes the blackout state at 22:17 on June 18 without showing internal upstream wiring.',
    rawQuote:
      'Measured at 22:17 on June 18: Streetlamp #07 shows zero light output (1.8 lux at pavement level).',
  },
  'SLC-09': {
    locator: 'Box #3 · South Street Spill Light',
    headline: 'South Street storefront spill light forms bright corridor attracting East Alley detours',
    summary:
      'Right side of the frame shows convenience stores lighting the South Street sidewalk, explaining why pedestrians consistently divert away from dark East Alley.',
    fields: [
      { label: 'Image Region', value: 'Box #3 (South Street spill-light corridor)' },
      { label: 'Spatial Mechanism', value: 'Commercial spill light substitutes municipal lighting' },
    ],
    boundary:
      'Illustrates sharp spatial luminance contrast without quantifying hourly pedestrian density.',
    rawQuote:
      'Convenience store and retail spill light along South Street creates a bright walkway drawing nighttime detours.',
  },
  'SLC-10': {
    locator: '00:04–00:16 · Frame A',
    headline: '21:30 walk video records Streetlamp #07 dark with East Alley illuminance under 2 lux',
    summary:
      'Continuous moving footage and field narration confirm Streetlamp #07 is dark at 21:30 and curb edges are barely legible.',
    fields: [
      { label: 'Video Window', value: '00:04–00:16 (Frame A)' },
      { label: 'Visual Reading', value: 'Streetlamp #07 dark · <2 lux pavement' },
    ],
    boundary:
      'Covers the 21:30 dusk-walk window; late-night hours after midnight are not recorded in this clip.',
    rawQuote:
      'Entering East Alley Corner at 21:30—Streetlamp #07 overhead is completely dark and curb steps are barely visible.',
  },
  'SLC-11': {
    locator: '00:17–00:35 · Frames B–C',
    headline: 'Walk video captures three commuters pausing at the dark boundary and joining South Street',
    summary:
      'Unbroken pan from the dark alley turnback to bright South Street demonstrates how localized outage reshapes nighttime walking routes.',
    fields: [
      { label: 'Video Window', value: '00:17–00:35 (Frames B–C)' },
      { label: 'Behavioral Sample', value: '3 commuters turn back and detour' },
    ],
    boundary:
      'Representative behavioral sequence from a single evening observation window.',
    rawQuote:
      'Three evening commuters reached the dark boundary, immediately turned back, and diverted onto well-lit South Street.',
  },
  'SLC-12': {
    locator: 'Box #1 · R-04 Contactor Close-Up',
    headline: 'Dusk contactor inside R-04 is heavily oxidized and fails to latch after sunset',
    summary:
      'June 19 open-cabinet macro photo reveals blackened, pitted copper contacts on contactor #3, corroborating the 0.1 Hz clicking heard in patrol audio.',
    fields: [
      { label: 'Fault Component', value: 'Dusk Contactor #3 inside R-04' },
      { label: 'Visual Sign', value: 'Severe copper contact oxidation & pitting' },
    ],
    boundary:
      'Confirms physical contact corrosion inside R-04 without logging upstream feeder load metrics.',
    rawQuote:
      'Copper contacts on photocell contactor #3 inside R-04 are blackened and pitted, clicking without completing nighttime latch.',
  },
  'SLC-13': {
    locator: 'Box #2 · Branch #4 Terminal Block',
    headline: 'Branch #4 inside R-04 Relay Cabinet directly feeds East Alley Streetlamp #07',
    summary:
      'Internal terminal markings confirm circuit #4 supplies Streetlamp #07 at East Alley Corner, locking in upstream-downstream hardware topology.',
    fields: [
      { label: 'Supply Circuit', value: 'Branch #4 → Streetlamp #07' },
      { label: 'Inspection Time', value: 'Jun 19, 10:05' },
    ],
    boundary:
      'Confirms physical circuit wiring between R-04 and Streetlamp #07.',
    rawQuote:
      'Circuit label confirms Branch #4 directly feeds Streetlamp #07 at East Alley Corner.',
  },
  'SLC-14': {
    locator: 'Page 1 · Table 1',
    headline: 'Post-21:00 East Alley footfall plunged 62% while South Street rose 48%',
    summary:
      'Six-night infrared sensor totals quantify neighborhood-scale pedestrian avoidance of East Alley and spillover onto South Street.',
    fields: [
      { label: 'East Alley Footfall', value: '-62% vs. baseline (after 21:00)' },
      { label: 'South Street Footfall', value: '+48% vs. baseline (after 21:00)' },
    ],
    boundary:
      'Aggregates total crossings across six nights without demographic breakdown.',
    rawQuote:
      'Table 1 (Jun 14–19, 21:00–24:00): Nighttime pedestrian crossings at East Alley Corner dropped 62% vs. baseline; South Street commercial corridor rose 48% over the same window.',
    highlightSpan:
      'Nighttime pedestrian crossings at East Alley Corner dropped 62% vs. baseline; South Street commercial corridor rose 48%',
  },
};

export const CASE_04_EN_LENSES: Record<
  'balanced' | 'safety' | 'audit',
  {
    name: string;
    shortLabel: string;
    tagline: string;
    description: string;
    entityTypes: Record<string, Pick<OntologyEntityType, 'name' | 'description' | 'examples'>>;
    relationTypes: Record<string, Pick<OntologyRelationType, 'name' | 'label' | 'description'>>;
  }
> = {
  balanced: {
    name: 'Socio-Technical Synthesis Lens',
    shortLabel: 'Socio-Technical',
    tagline: 'Balances lighting fixtures, municipal tickets, nighttime outages, and pedestrian detours',
    description:
      'Jointly tracks physical hardware, administrative work orders, blackout conditions, and pedestrian route shifts for cross-modal contradiction auditing.',
    entityTypes: {
      'ET-ASSET': {
        name: 'Lighting & Power Assets',
        description: 'Municipal streetlights, pole drivers, and dusk-control relay cabinets.',
        examples: 'Streetlamp #07, R-04 Relay Cabinet',
      },
      'ET-PLACE': {
        name: 'Spatial Corridors & Corners',
        description: 'Alleyway intersections and commercial streets experiencing outages or detours.',
        examples: 'East Alley Corner, South Street Corridor',
      },
      'ET-EVENT': {
        name: 'Outage & Field Conditions',
        description: 'Field-observed blackout zones, lux drops, or operational anomalies.',
        examples: 'Post-Repair Night Blackout',
      },
      'ET-ACTOR': {
        name: 'Residents & Commuters',
        description: 'Residents, evening commuters, and field researchers affected by night lighting.',
        examples: 'Resident Ms. Lin',
      },
      'ET-RECORD': {
        name: 'Municipal Work Orders',
        description: 'Official repair tickets, closure logs, and maintenance sign-off records.',
        examples: 'Work Order #WO-612',
      },
    },
    relationTypes: {
      'RT-LOCATED': {
        name: 'LOCATED_AT',
        label: 'located at',
        description: 'Anchors municipal lighting or relay hardware to a specific street corner.',
      },
      'RT-REPAIRS': {
        name: 'LOGS_REPAIR_OF',
        label: 'logs repair of',
        description: 'Administrative work order claims completed repair on a target asset.',
      },
      'RT-AVOIDS': {
        name: 'AVOIDS_AT_NIGHT',
        label: 'avoids at night',
        description: 'Residents or walkers actively avoid an unlit blindspot after 21:00.',
      },
      'RT-DETOURS': {
        name: 'DETOURS_VIA',
        label: 'detours via',
        description: 'Pedestrians reroute along a better-lit corridor when avoiding dark segments.',
      },
      'RT-CONTRADICTS': {
        name: 'CONTRADICTS_RECORD',
        label: 'contradicts closure',
        description: 'Nighttime field measurements directly refute an official "repaired" status.',
      },
      'RT-CAUSES': {
        name: 'TRIGGERS_OUTAGE',
        label: 'triggers',
        description: 'Upstream relay or switching fault causes persistent nighttime blackout.',
      },
      'RT-SPILLOVER': {
        name: 'SPILLS_FOOTFALL_TO',
        label: 'spills footfall to',
        description: 'Pedestrian flow drops in the dark alley and shifts onto adjacent lit streets.',
      },
    },
  },
  safety: {
    name: 'Safety & Perception Lens',
    shortLabel: 'Safety & Perception',
    tagline: 'Centers perceived nighttime risk, dark-spot avoidance, and storefront spill-light attraction',
    description:
      'Sets aside administrative maintenance ledgers to highlight how luminance contrast shapes perceived safety and walking choices.',
    entityTypes: {
      'ET-ACTOR': {
        name: 'Nighttime Pedestrians',
        description: 'Residents and commuters navigating neighborhood streets after 21:00.',
        examples: 'Resident Ms. Lin',
      },
      'ET-PLACE': {
        name: 'Public Walking Spaces',
        description: 'Contrasting dark alley segments and brightly lit commercial sidewalks.',
        examples: 'East Alley Corner, South Street Corridor',
      },
      'ET-EVENT': {
        name: 'Lighting Safety Hazard',
        description: 'Sustained blackout or low-lux blindspots that erode visibility and comfort.',
        examples: 'Post-Repair Night Blackout',
      },
      'ET-ASSET': {
        name: 'Lighting Infrastructure',
        description: 'Luminaires and switching nodes governing corridor visibility.',
        examples: 'Streetlamp #07, R-04 Relay Cabinet',
      },
    },
    relationTypes: {
      'RT-AVOIDS': {
        name: 'AVOIDS_DARK_ZONE',
        label: 'avoids due to darkness',
        description: 'Walkers abandon an intended path due to low visibility and perceived risk.',
      },
      'RT-DETOURS': {
        name: 'REROUTES_TO_LIT_STREET',
        label: 'detours onto',
        description: 'Walkers gravitate toward storefront spill light along adjacent streets.',
      },
      'RT-LOCATED': {
        name: 'COVERS_CORNER',
        label: 'located at',
        description: 'Fixture outage directly defines the spatial extent of the dark zone.',
      },
      'RT-CAUSES': {
        name: 'CREATES_BLINDSPOT',
        label: 'causes hazard',
        description: 'Hardware failure creates an acute nighttime visibility hazard.',
      },
      'RT-SPILLOVER': {
        name: 'DIVERTS_FOOT_TRAFFIC',
        label: 'diverts footfall to',
        description: 'Foot traffic contracts in the dark zone and concentrates along lit blocks.',
      },
    },
  },
  audit: {
    name: 'Ops & Fault-Chain Lens',
    shortLabel: 'Ops & Fault Chain',
    tagline: 'Isolates ticket sign-off gaps, upstream relay hardware, and persistent blackout root causes',
    description:
      'Focuses on municipal repair workflows and electrical topology to trace how daytime bench sign-off masked a dusk-contactor failure.',
    entityTypes: {
      'ET-ASSET': {
        name: 'Electrical & Luminaire Assets',
        description: 'Pole drivers, dusk-control relay cabinets, and branch supply circuits.',
        examples: 'Streetlamp #07, R-04 Relay Cabinet',
      },
      'ET-RECORD': {
        name: 'Maintenance Ledger Tickets',
        description: 'Official work orders detailing repair actions, test conditions, and sign-off.',
        examples: 'Work Order #WO-612',
      },
      'ET-EVENT': {
        name: 'Unresolved Outage Fault',
        description: 'Persistent nighttime blackout recurring after ticket closure.',
        examples: 'Post-Repair Night Blackout',
      },
      'ET-PLACE': {
        name: 'Inspection Coordinates',
        description: 'Physical street locations for asset installation and nighttime lux audits.',
        examples: 'East Alley Corner',
      },
    },
    relationTypes: {
      'RT-REPAIRS': {
        name: 'CLAIMS_REPAIRED',
        label: 'logged as repaired',
        description: 'Work order logs component replacement and marks the asset closed.',
      },
      'RT-CONTRADICTS': {
        name: 'INVALIDATES_CLOSURE',
        label: 'refutes closure',
        description: 'Post-repair nighttime blackout measurements refute daytime ticket closure.',
      },
      'RT-CAUSES': {
        name: 'UPSTREAM_FAULT_CAUSE',
        label: 'triggers blackout',
        description: 'R-04 dusk-contactor oxidation prevents nighttime power delivery.',
      },
      'RT-LOCATED': {
        name: 'INSTALLED_AT',
        label: 'installed at',
        description: 'Pinpoints the physical inspection corner of the faulted asset.',
      },
    },
  },
};

const CASE_04_EN_NODES_MAP: Record<
  string,
  Pick<CanonicalNodeRecord, 'canonicalName' | 'aliases' | 'description'>
> = {
  'node-lamp-07': {
    canonicalName: 'Streetlamp #07',
    aliases: ['East Alley Pole #07', 'Luminaire #7'],
    description:
      'Municipal streetlight at East Alley Corner; Work Order #WO-612 logged a June 12 driver replacement, yet it remained unlit across June 16–18 nights.',
  },
  'node-east-alley': {
    canonicalName: 'East Alley Corner',
    aliases: ['East Alley Dark Zone'],
    description:
      'Primary residential return corner where illuminance drops below 2 lux after 21:00 due to Streetlamp #07 remaining unlit.',
  },
  'node-wo-612': {
    canonicalName: 'Work Order #WO-612',
    aliases: ['Jun 12 Municipal Repair Log'],
    description:
      'Municipal lighting ticket closed at 14:20 on June 12 solely on the basis of a daytime bench continuity check.',
  },
  'node-lin': {
    canonicalName: 'Resident Ms. Lin',
    aliases: ['Ms. Lin', 'East Alley Resident'],
    description:
      'East Alley resident interviewed on June 16 who testified to detouring via South Street after 21:00.',
  },
  'node-south-street': {
    canonicalName: 'South Street Corridor',
    aliases: ['South Street'],
    description:
      'Adjacent retail corridor where storefront spill light illuminates the sidewalk and absorbs nighttime detour footfall.',
  },
  'node-blackout': {
    canonicalName: 'Post-Repair Night Blackout',
    aliases: ['22:15 Night Outage', 'East Alley Blackout'],
    description:
      'Persistent nighttime blackout across June 16–18 corroborated by multimodal field evidence (1.8 lux measured).',
  },
  'node-relay-r04': {
    canonicalName: 'R-04 Wall Relay Cabinet',
    aliases: ['R-04 Dusk Contactor', 'Relay Box R-04'],
    description:
      'Upstream dusk-switching cabinet on the East Alley brick corner; skipped during daytime testing and heard clicking every 10 seconds without latching.',
  },
};

const CASE_04_EN_MENTIONS_MAP: Record<
  string,
  Pick<EntityMention, 'canonicalName' | 'locator' | 'excerpt' | 'rationale'>
> = {
  'M-01': {
    canonicalName: 'Streetlamp #07',
    locator: 'Page 2 · Work Order #WO-612',
    excerpt: 'Crew replaced the internal LED driver inside Streetlamp #07 at East Alley Corner.',
    rationale: 'Target luminaire ID explicitly cited in the municipal work order.',
  },
  'M-02': {
    canonicalName: 'Streetlamp #07',
    locator: 'Box #1 · Unlit Streetlamp #07',
    excerpt: 'Measured at 22:17 on June 18: Streetlamp #07 shows zero light output (1.8 lux).',
    rationale: 'Night field photo bounding box directly isolates the unlit luminaire head.',
  },
  'M-03': {
    canonicalName: 'Streetlamp #07',
    locator: '00:04–00:16 · Frame A',
    excerpt: 'Entering East Alley Corner at 21:30—Streetlamp #07 overhead is completely dark.',
    rationale: 'Night walk video and narration jointly confirm the unlit state.',
  },
  'M-04': {
    canonicalName: 'East Alley Corner',
    locator: 'Page 2 · Work Order #WO-612',
    excerpt: 'Streetlamp #07 at East Alley Corner internal LED driver.',
    rationale: 'Work order specifies the intersection where the luminaire is installed.',
  },
  'M-05': {
    canonicalName: 'East Alley Corner',
    locator: '00:18 · Interview',
    excerpt: 'The moment it passes 9 PM, East Alley Corner is still pitch black.',
    rationale: 'Resident interview identifies the exact dark intersection.',
  },
  'M-06': {
    canonicalName: 'East Alley Corner',
    locator: '00:17–00:35 · Frames B–C',
    excerpt: 'Three evening commuters reached the East Alley dark boundary and turned back.',
    rationale: 'Walk video captures pedestrians turning back at the East Alley corner boundary.',
  },
  'M-07': {
    canonicalName: 'Work Order #WO-612',
    locator: 'Page 2 · Work Order #WO-612',
    excerpt: 'Work Order #WO-612 (Closed Jun 12, 14:20).',
    rationale: 'Official ticket identifier in the municipal maintenance log.',
  },
  'M-08': {
    canonicalName: 'Resident Ms. Lin',
    locator: '00:18 · Interview',
    excerpt: 'Resident Ms. Lin reports East Alley Corner remains dark after 21:00.',
    rationale: 'Primary resident interviewee in the June 16 transcript.',
  },
  'M-09': {
    canonicalName: 'South Street Corridor',
    locator: '01:04 · Interview',
    excerpt: 'Everyone detours along South Street where shopfront lights illuminate the sidewalk.',
    rationale: 'Interview explicitly names South Street as the nighttime detour route.',
  },
  'M-10': {
    canonicalName: 'South Street Corridor',
    locator: 'Box #3 · South Street Spill Light',
    excerpt: 'Convenience store and retail spill light along South Street creates a bright walkway.',
    rationale: 'Night photo captures the shop-lit South Street corridor.',
  },
  'M-11': {
    canonicalName: 'Post-Repair Night Blackout',
    locator: '00:02–00:14',
    excerpt: 'Work Order #WO-612 marked this repaired six days ago, yet Streetlamp #07 is completely unlit.',
    rationale: 'Night patrol audio confirms persistent post-repair blackout.',
  },
  'M-12': {
    canonicalName: 'Post-Repair Night Blackout',
    locator: 'Box #1 · Unlit Streetlamp #07',
    excerpt: 'Measured at 22:17 on June 18: Streetlamp #07 shows zero light output (1.8 lux).',
    rationale: 'Lux reading and night photo confirm the ongoing blackout.',
  },
  'M-13': {
    canonicalName: 'R-04 Wall Relay Cabinet',
    locator: 'Page 2 · Footnote B',
    excerpt: 'Photocell switching unit (R-04 Wall Relay Cabinet) skipped nighttime load latch testing.',
    rationale: 'Document footnote identifies the upstream relay cabinet left untested at night.',
  },
  'M-14': {
    canonicalName: 'R-04 Wall Relay Cabinet',
    locator: '00:15–00:29',
    excerpt: 'Beside the wall-mounted R-04 Relay Cabinet, there is a steady click every ten seconds.',
    rationale: 'Field audio captures cyclic unlatched clicking from R-04 pending open-box check.',
  },
  'M-15': {
    canonicalName: 'R-04 Wall Relay Cabinet',
    locator: 'Box #1 · R-04 Contactor Close-Up',
    excerpt: 'Copper contacts on photocell contactor #3 are blackened and pitted, failing to latch.',
    rationale: 'Daytime open-cabinet inspection photo directly documents hardware oxidation.',
  },
  'M-16': {
    canonicalName: 'Streetlamp #07',
    locator: 'Box #2 · Branch #4 Terminal Block',
    excerpt: 'Branch #4 terminal label confirms direct supply to East Alley Streetlamp #07.',
    rationale: 'Enclosure circuit label verifies upstream-to-luminaire supply link.',
  },
  'M-17': {
    canonicalName: 'South Street Corridor',
    locator: 'Page 1 · Table 1',
    excerpt: 'South Street commercial corridor nighttime footfall rose 48%.',
    rationale: 'Infrared counter report quantifies the South Street footfall surge.',
  },
};

const CASE_04_EN_RELATIONS_NOTES: Record<string, string> = {
  'REL-01':
    'Municipal ticket #WO-612, the June 18 night photo, and the 21:30 walk video all place Streetlamp #07 at East Alley Corner.',
  'REL-02':
    'Municipal repair log records Work Order #WO-612 replacing Streetlamp #07 internal driver at 14:20 on June 12 and closing the ticket.',
  'REL-03':
    'Resident Ms. Lin testified to avoiding pitch-black East Alley Corner after 21:00, corroborated by walk video of commuters turning back.',
  'REL-04':
    'Nighttime walkers avoiding East Alley consistently reroute along South Street, relying on storefront spill light for sidewalk visibility.',
  'REL-05':
    'Five-source evidence across PDF, interview, audio, photo, and video shows Streetlamp #07 still pitch dark across June 16–18 nights, directly contradicting #WO-612’s June 12 repair closure.',
  'REL-06':
    'Combining Footnote B (skipped nighttime R-04 test) with patrol audio of 0.1 Hz clicking points to an upstream dusk-relay fault triggering the blackout.',
  'REL-07':
    'Open-cabinet inspection photo confirms R-04 at East Alley Corner directly feeds Streetlamp #07 via Branch #4 and has an oxidized dusk contactor #3.',
  'REL-08':
    'Infrared pedestrian counter data (East Alley -62% / South Street +48%) cross-validates on-site patrol observations of nighttime spillover.',
};

export const CASE_04_EN_MSG_01_TEXT =
  'Hi, I’m Sidekick. This sample project currently holds 5 multimodal sources (11 research excerpts) spanning documents, audio, photos, and video. Ask me to isolate contradiction excerpts, switch ontology lenses, or highlight unresolved tensions in the knowledge graph and draft a grounded brief.';

const SAMPLE_SHORT_TITLES: Record<string, Record<AppLocale, string>> = {
  'SRC-01': { zh: '市政维修日志', en: 'Municipal Repair Log' },
  'SRC-02': { zh: '居民林女士访谈', en: 'Ms. Lin Interview' },
  'SRC-03': { zh: '东巷夜间巡检录音', en: 'East Alley Night Audio' },
  'SRC-04': { zh: '东巷夜间实拍照片', en: 'East Alley Night Photo' },
  'SRC-05': { zh: '21:30 东巷夜间走查视频', en: '21:30 Dusk Walk Video' },
  'SRC-06': { zh: 'R-04 继电箱巡检照片', en: 'R-04 Cabinet Photo' },
  'SRC-07': { zh: '夜间红外客流统计 PDF', en: 'IR Footfall Report PDF' },
};

const ZH_SEED_SOURCES_BY_ID = new Map(
  [...INITIAL_SOURCES, ...STAGED_PRESET_SOURCES.map((p) => p.source)].map((s) => [s.id, s]),
);
const ZH_SEED_SLICES_BY_ID = new Map(
  [...INITIAL_SLICES, ...STAGED_PRESET_SOURCES.flatMap((p) => p.slices)].map((sl) => [
    sl.id,
    sl,
  ]),
);
const ZH_SEED_THEMES_BY_SLUG = new Map(CASE_04_THEMES.map((t) => [t.slug, t]));
const ZH_SEED_LENSES_BY_ID = new Map(CASE_04_LENSES.map((l) => [l.id, l]));
const ZH_SEED_NODES_BY_ID = new Map(CASE_04_INITIAL_NODES.map((n) => [n.id, n]));
const ZH_SEED_MENTIONS_BY_ID = new Map(
  [...INITIAL_MENTIONS, ...STAGED_PRESET_SOURCES.flatMap((p) => p.mentions)].map((m) => [
    m.id,
    m,
  ]),
);
const ZH_SEED_RELATIONS_BY_ID = new Map(
  [...INITIAL_RELATIONS, ...STAGED_PRESET_SOURCES.flatMap((p) => p.relations)].map((r) => [
    r.id,
    r,
  ]),
);

// An empty database can assign SRC-01 to an upload before the sample exists.
function sampleShortTitle(src: ProjectSource, locale: AppLocale): string | undefined {
  const templateId = case04TemplateId(src.id);
  const original = ZH_SEED_SOURCES_BY_ID.get(templateId);
  if (original && src.title === original.title && src.filename === original.filename) {
    return SAMPLE_SHORT_TITLES[templateId]?.[locale];
  }
}

function localizeSourceEn(src: ProjectSource): ProjectSource {
  const templateId = case04TemplateId(src.id);
  const en = CASE_04_EN_SOURCES_MAP[templateId];
  if (!en) return src;
  const zhSeed = ZH_SEED_SOURCES_BY_ID.get(templateId);
  const titleUnchanged = !zhSeed || src.title === zhSeed.title;
  const summaryUnchanged = !zhSeed || src.summary === zhSeed.summary;
  const metaUnchanged = !zhSeed || src.meta === zhSeed.meta;

  return {
    ...src,
    shortTitle: sampleShortTitle(src, 'en'),
    title: titleUnchanged ? en.title : src.title,
    meta: metaUnchanged ? en.meta : src.meta,
    summary: summaryUnchanged ? en.summary : src.summary,
    segments: src.segments?.map((seg) => {
      const segEn = en.segments?.[seg.id];
      return segEn ? { ...seg, ...segEn } : seg;
    }),
    regions: src.regions?.map((reg) => {
      const regEn = en.regions?.[reg.id];
      return regEn ? { ...reg, ...regEn } : reg;
    }),
    keyframes: src.keyframes?.map((kf) => {
      const kfEn = en.keyframes?.[kf.id];
      return kfEn ? { ...kf, ...kfEn } : kf;
    }),
  };
}

function localizeSliceEn(sl: DataSlice): DataSlice {
  const templateId = case04TemplateId(sl.id);
  const en = CASE_04_EN_SLICES_MAP[templateId];
  const mappedSignals = sl.signals.map((sig) => SIGNAL_ZH_TO_EN.get(sig) ?? sig);
  if (!en) {
    return mappedSignals.some((s, i) => s !== sl.signals[i])
      ? { ...sl, signals: mappedSignals }
      : sl;
  }
  const zhSeed = ZH_SEED_SLICES_BY_ID.get(templateId);
  const headlineUnchanged = !zhSeed || sl.headline === zhSeed.headline;
  const summaryUnchanged = !zhSeed || sl.summary === zhSeed.summary;

  return {
    ...sl,
    locator: en.locator,
    headline: headlineUnchanged ? en.headline : sl.headline,
    summary: summaryUnchanged ? en.summary : sl.summary,
    fields: en.fields,
    signals: mappedSignals,
    boundary: en.boundary,
    ...(en.rawQuote !== undefined ? { rawQuote: en.rawQuote } : {}),
    ...(en.highlightSpan !== undefined ? { highlightSpan: en.highlightSpan } : {}),
  };
}

function localizeEntityTypeEn(
  et: OntologyEntityType,
  lensKey: 'balanced' | 'safety' | 'audit',
): OntologyEntityType {
  const enEt =
    CASE_04_EN_LENSES[lensKey]?.entityTypes[et.id] ??
    CASE_04_EN_LENSES.balanced.entityTypes[et.id];
  if (!enEt) return et;
  const zhLens = ZH_SEED_LENSES_BY_ID.get(lensKey) ?? ZH_SEED_LENSES_BY_ID.get('balanced');
  const zhEt = zhLens?.entityTypes.find((x) => x.id === et.id);
  if (zhEt && et.name !== zhEt.name) {
    return et;
  }
  return {
    ...et,
    name: enEt.name,
    description: !zhEt || et.description === zhEt.description ? enEt.description : et.description,
    examples: !zhEt || et.examples === zhEt.examples ? enEt.examples : et.examples,
  };
}

function localizeRelationTypeEn(
  rt: OntologyRelationType,
  lensKey: 'balanced' | 'safety' | 'audit',
): OntologyRelationType {
  const enRt =
    CASE_04_EN_LENSES[lensKey]?.relationTypes[rt.id] ??
    CASE_04_EN_LENSES.balanced.relationTypes[rt.id];
  if (!enRt) return rt;
  const zhLens = ZH_SEED_LENSES_BY_ID.get(lensKey) ?? ZH_SEED_LENSES_BY_ID.get('balanced');
  const zhRt = zhLens?.relationTypes.find((x) => x.id === rt.id);
  if (zhRt && rt.label !== zhRt.label && rt.name !== zhRt.name) {
    return rt;
  }
  return {
    ...rt,
    name: enRt.name,
    label: enRt.label,
    description: !zhRt || rt.description === zhRt.description ? enRt.description : rt.description,
  };
}

function localizeLensItemEn(lens: ProjectLensItem): ProjectLensItem {
  const key = (lens.slug ?? lens.id) as 'balanced' | 'safety' | 'audit';
  if (key !== 'balanced' && key !== 'safety' && key !== 'audit') {
    return lens;
  }
  const enLens = CASE_04_EN_LENSES[key];
  const zhSeed = ZH_SEED_LENSES_BY_ID.get(key);
  const nameUnchanged = !zhSeed || lens.name === zhSeed.name;

  return {
    ...lens,
    name: nameUnchanged ? enLens.name : lens.name,
    shortLabel: !zhSeed || lens.shortLabel === zhSeed.shortLabel ? enLens.shortLabel : lens.shortLabel,
    tagline: !zhSeed || lens.tagline === zhSeed.tagline ? enLens.tagline : lens.tagline,
    description:
      !zhSeed || lens.description === zhSeed.description ? enLens.description : lens.description,
    entityTypes: lens.entityTypes.map((et) => localizeEntityTypeEn(et, key)),
    relationTypes: lens.relationTypes.map((rt) => localizeRelationTypeEn(rt, key)),
  };
}

const PRESET_BADGES_EN: Record<string, string> = {
  'PRESET-IMG-RELAY': 'Hardware Proof',
  'PRESET-PDF-SENSOR': 'Quantitative Proof',
};

export function getStagedPresetSourcesForLocale(
  locale: AppLocale,
): ReadonlyArray<StagedPresetSource> {
  if (locale === 'zh') return STAGED_PRESET_SOURCES;
  return STAGED_PRESET_SOURCES.map((preset) => ({
    ...preset,
    badge: PRESET_BADGES_EN[preset.presetId] ?? preset.badge,
    source: localizeSourceEn(preset.source),
    slices: preset.slices.map(localizeSliceEn),
    mentions: preset.mentions.map((m) => {
      const enM = CASE_04_EN_MENTIONS_MAP[m.id];
      return enM ? { ...m, ...enM } : m;
    }),
    relations: preset.relations.map((r) => {
      const note = CASE_04_EN_RELATIONS_NOTES[r.id];
      return note ? { ...r, evidenceNote: note } : r;
    }),
  }));
}

export function synthesizeDeliverableForLocale(
  state: StudioState,
  kind: DeliverableKind,
  locale: AppLocale,
  customPrompt?: string,
  includeAllDiscovered = true,
): GeneratedArtifact | null {
  if (locale === 'zh') return null;

  const fullGraph = deriveKnowledgeGraph(state, true);
  const activeGraph = includeAllDiscovered ? fullGraph : deriveKnowledgeGraph(state, false);
  const pendingLeads = includeAllDiscovered
    ? []
    : fullGraph.edges.filter((e) => e.status === 'suggested');
  const nodes = activeGraph.nodes;
  const edges = activeGraph.edges;
  const sourcesByTemplate = new Map(state.sources.map((s) => [case04TemplateId(s.id), s]));
  const focusedSlices = new Map(
    state.slices
      .filter((sl) => sl.focused && sourcesByTemplate.get(case04TemplateId(sl.sourceId))?.included)
      .map((sl) => [case04TemplateId(sl.id), sl]),
  );
  const cite = (...ids: string[]): string => {
    const present = ids.flatMap((id) => focusedSlices.get(id)?.id ?? []);
    return present.length > 0 ? ` (${present.map((id) => `[${id}]`).join(', ')})` : '';
  };

  const evidenceGaps = [];
  if (pendingLeads.length > 0) {
    evidenceGaps.push({
      id: 'gap-pending-leads',
      label: `Review ${pendingLeads.length} unverified lead${pendingLeads.length === 1 ? '' : 's'}`,
      detail: 'Unverified hypothesis edges are excluded from formal sign-off.',
      actionType: 'review_lead' as const,
      payload: pendingLeads[0].id,
    });
  }
  if (!sourcesByTemplate.has('SRC-06')) {
    evidenceGaps.push({
      id: 'gap-relay-photo',
      label: 'R-04 Cabinet Inspection Photo',
      detail: 'Verify whether dusk contactor #3 inside R-04 is oxidized and pitted.',
      actionType: 'ingest_preset' as const,
      payload: 'PRESET-IMG-RELAY',
    });
  }
  if (!sourcesByTemplate.has('SRC-07')) {
    evidenceGaps.push({
      id: 'gap-footfall-sensor',
      label: 'Night IR Footfall Report PDF',
      detail: 'Add corridor-scale post-21:00 pedestrian counts across East Alley and South Street.',
      actionType: 'ingest_preset' as const,
      payload: 'PRESET-PDF-SENSOR',
    });
  }
  if (nodes.length > 0) {
    evidenceGaps.push({
      id: 'gap-custom-source',
      label: 'Add Field Note',
      detail: 'Append a new on-site observation or interview transcript to Stage 01.',
      actionType: 'open_add_source' as const,
      payload: 'modal',
    });
  }

  const hasContradictionVerified = edges.some(
    (e) =>
      e.status === 'verified' &&
      (e.relationTypeId === 'RT-CONTRADICTS' ||
        e.relationName.includes('CONTRADICT') ||
        e.relationName.includes('INVALIDATE')),
  );
  const hasRelayCauseVerified = edges.some(isVerifiedRelayCause);
  const cabinet = sourcesByTemplate.get('SRC-06');
  const hasCabinetInspection = cabinet?.included &&
    ['SLC-12', 'SLC-13'].every((id) => focusedSlices.get(id)?.sourceId === cabinet.id);
  const footfall = sourcesByTemplate.get('SRC-07');
  const hasFootfallSource = footfall?.included && focusedSlices.get('SLC-14')?.sourceId === footfall.id;
  const multiModalNodes = nodes.filter((n) => n.modalities.length >= 2);
  const subtitle = `${nodes.length} entities · ${edges.length} relations · v${state.schemaVersion}`;

  const buildTimelineSectionsEn = () => [
    {
      heading: 'Jun 12 · Daytime Repair Closure',
      takeaway:
        'Work Order #WO-612 closed at 14:20 after driver replacement without nighttime verification.',
      body: `Municipal Repair Log (${sourcesByTemplate.get('SRC-01')?.id ?? 'SRC-01'}) records crew replacing the internal driver inside Streetlamp #07 at East Alley Corner at 14:20 and closing #WO-612 on a daytime bench test alone.`,
      citedNodeIds: ['node-wo-612', 'node-lamp-07'].filter((id) =>
        nodes.some((n) => n.id === id),
      ),
      citedEdgeIds: edges
        .filter((e) => e.id === 'REL-02' || e.id === 'REL-01')
        .map((e) => e.id),
    },
    {
      heading: 'Jun 16–18 · Persistent Nighttime Blackout',
      takeaway: hasContradictionVerified
        ? 'Field observations confirm post-repair darkness and pedestrian detours onto South Street.'
        : 'Detour baseline confirmed; June 18 blackout tension awaits graph confirmation.',
      body: hasContradictionVerified
        ? 'Ms. Lin’s interview (Jun 16) and night patrol audio/photos (Jun 18, 22:15–22:17) cross-verify Streetlamp #07 remained dark after repair, refuting #WO-612 and pushing walkers onto South Street.'
        : 'Grounded baseline links Resident Ms. Lin avoiding East Alley after 21:00 and detouring via South Street; inspect the dashed contradiction edge on the graph to lock the June 18 conflict.',
      citedNodeIds: ['node-lin', 'node-east-alley', 'node-south-street', 'node-blackout'].filter(
        (id) => nodes.some((n) => n.id === id),
      ),
      citedEdgeIds: edges
        .filter((e) => ['REL-03', 'REL-04', 'REL-05'].includes(e.id))
        .map((e) => e.id),
    },
    {
      heading: 'Diagnostic Fault Vector',
      takeaway: hasRelayCauseVerified
        ? 'R-04 Wall Relay Cabinet confirmed as the upstream dusk-latch fault.'
        : 'Upstream R-04 causal link remains a working hypothesis.',
      body: hasRelayCauseVerified
        ? 'R-04 Wall Relay Cabinet is linked as the upstream switching failure triggering the blackout; remediation should replace the dusk contactor rather than swapping pole drivers.'
        : 'Tracing the blackout to R-04 Wall Relay Cabinet is currently represented as a dashed hypothesis pending open-enclosure inspection.',
      citedNodeIds: ['node-relay-r04', 'node-blackout'].filter((id) =>
        nodes.some((n) => n.id === id),
      ),
      citedEdgeIds: edges
        .filter((e) => e.id === 'REL-06' || e.id === 'REL-07')
        .map((e) => e.id),
    },
  ];

  if (kind === 'timeline') {
    return {
      kind: 'timeline',
      ...(customPrompt?.trim() ? { customPrompt: customPrompt.trim() } : {}),
      title: 'Grounded Evidence Timeline',
      subtitle,
      generatedAtVersion: state.schemaVersion,
      groundedNodeCount: nodes.length,
      groundedEdgeCount: edges.length,
      evidenceGaps,
      sections: buildTimelineSectionsEn(),
    };
  }

  if (kind === 'custom' && customPrompt?.trim()) {
    const cleanPrompt = customPrompt.trim();
    const lower = cleanPrompt.toLowerCase();
    const isTimeline = /timeline|chrono|sequence|date|时间线|时间轴/i.test(lower);
    const isMemo =
      /memo|email|mayor|city|stakeholder|letter|briefing|备忘录|汇报|干系人|邮件/i.test(lower);

    return {
      kind: 'custom',
      customPrompt: cleanPrompt,
      title: isTimeline
        ? 'Grounded Evidence Timeline'
        : isMemo
        ? 'Stakeholder Escalation Memo'
        : `Custom Brief · ${cleanPrompt.slice(0, 36)}${cleanPrompt.length > 36 ? '…' : ''}`,
      subtitle,
      generatedAtVersion: state.schemaVersion,
      groundedNodeCount: nodes.length,
      groundedEdgeCount: edges.length,
      evidenceGaps,
      sections: isTimeline
        ? buildTimelineSectionsEn()
        : [
            {
              heading: '1. Grounded Findings',
              takeaway: `Backed by ${edges.length} graph relation${edges.length === 1 ? '' : 's'}${
                hasFootfallSource ? ' · East Alley -62% / South Street +48%' : ''
              }.`,
              body:
                edges.length > 0
                  ? `Addressing "${cleanPrompt}" strictly from active graph triples: ${edges
                      .slice(0, 4)
                      .map((e) => `${e.fromName} ${e.relationLabel} ${e.toName}`)
                      .join('; ')}.${
                      hasFootfallSource
                        ? ' Infrared counters further confirm a 62% post-21:00 drop in East Alley and a 48% spillover rise on South Street.'
                        : ''
                    }`
                  : 'No active grounded relations in scope yet; adjust slice filters in Stage 01 or ontology lenses in Stage 02.',
              citedNodeIds: nodes.slice(0, 4).map((n) => n.id),
              citedEdgeIds: edges.slice(0, 4).map((e) => e.id),
            },
            {
              heading: '2. Epistemic Boundaries',
              takeaway: hasContradictionVerified
                ? 'Work Order #WO-612 contradiction is grounded for external citation.'
                : 'Unverified dashed leads are withheld from formal assertions.',
              body: hasContradictionVerified
                ? 'The core tension between daytime administrative closure (#WO-612) and persistent nighttime blackout is grounded across multimodal sources.'
                : 'Only verified baseline triples are asserted above; dashed hypothesis edges remain separated to prevent over-claiming.',
              citedNodeIds: ['node-wo-612', 'node-blackout'].filter((id) =>
                nodes.some((n) => n.id === id),
              ),
              citedEdgeIds: edges
                .filter((e) => e.id === 'REL-05' || e.id === 'REL-06')
                .map((e) => e.id),
            },
            {
              heading: '3. Recommended Next Steps',
              takeaway: hasRelayCauseVerified
                ? 'Replace R-04 dusk contactor and require post-sunset lux sign-off.'
                : 'Inspect dashed R-04 leads or attach daytime R-04 cabinet photo.',
              body: hasRelayCauseVerified
                ? 'Dispatch electrical crew to replace oxidized contactor #3 inside R-04 and mandate post-sunset lux verification before closing lighting tickets.'
                : 'Inspect remaining dashed leads on the graph or import the daytime R-04 interior photo to close the hardware causal loop.',
              citedNodeIds: ['node-relay-r04', 'node-lamp-07'].filter((id) =>
                nodes.some((n) => n.id === id),
              ),
              citedEdgeIds: edges
                .filter((e) => e.id === 'REL-06' || e.id === 'REL-07')
                .map((e) => e.id),
            },
          ],
    };
  }

  if (kind === 'design') {
    return {
      kind: 'design',
      title: 'Lighting Ops & Corridor Retrofit Design Brief',
      subtitle: `${edges.length} relations · v${state.schemaVersion}`,
      generatedAtVersion: state.schemaVersion,
      groundedNodeCount: nodes.length,
      groundedEdgeCount: edges.length,
      evidenceGaps,
      sections: [
        {
          heading: 'A · Post-Sunset Closed-Loop Sign-Off',
          takeaway: hasContradictionVerified
            ? 'Mandate post-dusk lux confirmation before closing lighting work orders.'
            : 'Bind #WO-612 ticket closure to nighttime luminaire verification.',
          body: 'Upgrade daytime-bench-only ticket closures (#WO-612) to require post-sunset illuminance telemetry or field sign-off before marking a luminaire repaired.',
          citedNodeIds: ['node-wo-612', 'node-lamp-07'].filter((id) =>
            nodes.some((n) => n.id === id),
          ),
          citedEdgeIds: edges
            .filter((e) => e.id === 'REL-02' || e.id === 'REL-05')
            .map((e) => e.id),
        },
        {
          heading: 'B · R-04 Dusk Contactor Retrofit',
          takeaway: hasRelayCauseVerified
            ? 'Upgrade R-04 mechanical contacts to a sealed solid-state dusk relay.'
            : 'Inspect upstream R-04 relay circuit before swapping pole drivers again.',
          body: hasRelayCauseVerified
            ? 'The verified link to R-04 supports testing a sealed solid-state switch at East Alley Corner.'
            : 'The R-04 fault remains a hypothesis. Test the dusk contactor under nighttime load before deciding on a retrofit.',
          citedNodeIds: ['node-lamp-07', 'node-east-alley', 'node-relay-r04'].filter((id) =>
            nodes.some((n) => n.id === id),
          ),
          citedEdgeIds: edges
            .filter((e) => e.id === 'REL-01' || e.id === 'REL-06' || e.id === 'REL-07')
            .map((e) => e.id),
        },
        {
          heading: 'C · East Alley–South Street Transition Bollards',
          takeaway: 'Add low-glare pedestrian bollards bridging the dark alley corner to South Street.',
          body: 'Install supplemental low-glare bollards between East Alley Corner and South Street storefront spill light to eliminate abrupt nighttime dark thresholds.',
          citedNodeIds: ['node-east-alley', 'node-south-street'].filter((id) =>
            nodes.some((n) => n.id === id),
          ),
          citedEdgeIds: edges
            .filter((e) => e.id === 'REL-03' || e.id === 'REL-04' || e.id === 'REL-08')
            .map((e) => e.id),
        },
      ],
    };
  }

  if (kind === 'contradictions') {
    return {
      kind: 'contradictions',
      title: 'Contradiction & Blindspot Audit',
      subtitle: `${edges.length} relations · v${state.schemaVersion}`,
      generatedAtVersion: state.schemaVersion,
      groundedNodeCount: nodes.length,
      groundedEdgeCount: edges.length,
      evidenceGaps,
      sections: [
        {
          heading: '01 · Jun 12 Ledger vs. Nighttime Field Reality',
          takeaway: hasContradictionVerified
            ? 'Confirmed conflict: Jun 16–18 multimodal measurements refute #WO-612 closure.'
            : 'Pending tension: inspect REL-05 to ground the #WO-612 conflict.',
          body: 'Work Order #WO-612 claims Streetlamp #07 was repaired on June 12, whereas the June 16 interview and June 18 patrol audio, photo, and walk video confirm persistent post-repair darkness.',
          citedNodeIds: ['node-wo-612', 'node-lamp-07', 'node-blackout'].filter((id) =>
            nodes.some((n) => n.id === id),
          ),
          citedEdgeIds: edges
            .filter((e) => e.id === 'REL-02' || e.id === 'REL-05')
            .map((e) => e.id),
        },
        {
          heading: '02 · Open Leads & Evidence Gaps',
          takeaway: `${pendingLeads.length} open lead${pendingLeads.length === 1 ? '' : 's'} · ${
            hasFootfallSource ? 'IR footfall counter attached' : 'Corridor footfall counter still missing'
          }.`,
          body: hasFootfallSource
            ? 'Night IR Footfall Report PDF provides corridor-wide quantification (East Alley -62% / South Street +48%).'
            : 'Ms. Lin’s interview captures lived detour behavior, while corridor-scale pedestrian counts await the Night IR Footfall Report PDF.',
          citedNodeIds: ['node-lin', 'node-east-alley'].filter((id) =>
            nodes.some((n) => n.id === id),
          ),
          citedEdgeIds: edges
            .filter((e) => e.id === 'REL-03' || e.id === 'REL-08')
            .map((e) => e.id),
        },
      ],
    };
  }

  return {
    kind: 'framework',
    title: 'Nighttime Mobility & Lighting Governance Framework',
    subtitle,
    generatedAtVersion: state.schemaVersion,
    groundedNodeCount: nodes.length,
    groundedEdgeCount: edges.length,
    evidenceGaps,
    sections: [
      {
        heading: '1. Analytical Dimensions',
        takeaway: `${state.entityTypes.length} ontology dimensions aligning ${multiModalNodes.length} cross-source entities across documents, audio, photos, and video.`,
        body:
          state.entityTypes.length > 0
            ? `The active ontology organizes evidence along ${state.entityTypes.length} structural dimensions (${state.entityTypes
                .map((e) => e.name)
                .join(', ')}), cross-referencing ${multiModalNodes.length} shared entities across maintenance tickets, resident interviews, patrol audio, field photography, and dusk walk footage (${
                multiModalNodes.map((n) => n.name).join(', ') || 'Streetlamp #07'
              })${cite('SLC-01', 'SLC-08', 'SLC-10')}.`
            : 'No entity types defined yet; induce or pick a lens in Stage 02.',
        citedNodeIds: nodes.slice(0, 3).map((n) => n.id),
        citedEdgeIds: edges.slice(0, 2).map((e) => e.id),
      },
      {
        heading: '2. Maintenance Sign-Off vs. Nighttime Experience',
        takeaway: hasContradictionVerified
          ? 'Nighttime observations contradict the repair sign-off. Walkers continue to detour onto South Street.'
          : 'Walkers detour onto South Street. The discrepancy with Work Order #WO-612 still needs verification.',
        body: `Work Order #WO-612 recorded a June 12 daytime LED driver swap on Streetlamp #07 and closed the ticket after a bench continuity check${cite('SLC-01')}, while Footnote B noted that the upstream R-04 dusk-switching relay was never tested under nighttime load${cite('SLC-02')}. Four days later, Resident Ms. Lin reported East Alley Corner dropping into darkness after 21:00${cite('SLC-03', 'SLC-04')}, corroborated by June 18 night patrol audio${cite('SLC-05')}, pavement readings below 2 lux${cite('SLC-08', 'SLC-10')}, and walk video capturing commuters turning back onto shop-lit South Street${cite('SLC-09', 'SLC-11')}.${hasFootfallSource ? ` Infrared counters further measure a 62% post-21:00 footfall drop in East Alley paired with a 48% spillover rise on South Street${cite('SLC-14')}.` : ''}`,
        citedNodeIds: ['node-lin', 'node-east-alley', 'node-south-street'].filter((id) =>
          nodes.some((n) => n.id === id),
        ),
        citedEdgeIds: edges
          .filter((e) => ['REL-02', 'REL-03', 'REL-04', 'REL-05'].includes(e.id))
          .map((e) => e.id),
      },
      {
        heading: '3. Field Verification & Retrofit Protocol',
        takeaway: hasRelayCauseVerified
          ? 'Check R-04 and repeat pavement light measurements after 21:00 before closing the ticket.'
          : 'Inspect the R-04 dusk contactor to test the suspected cause of the blackout.',
        body: hasRelayCauseVerified
          ? `The verified causal link points to R-04 as the source of the nighttime blackout.${
              hasCabinetInspection
                ? ` Cabinet photos show oxidized contacts and the Branch #4 feed to Streetlamp #07${cite('SLC-12', 'SLC-13')}.`
                : ''
            } Test the dusk contactor under load and check pavement illuminance after 21:00.`
          : `A fault at R-04 remains a hypothesis. Review the patrol recording${cite('SLC-06')} and ${
              hasCabinetInspection
                ? `the cabinet photos${cite('SLC-12', 'SLC-13')}`
                : 'obtain a daytime photo of the open cabinet'
            } to investigate the dusk contactor before attributing the blackout to it.`,
        citedNodeIds: nodes
          .filter((n) => n.id === 'node-lamp-07' || n.id === 'node-relay-r04')
          .map((n) => n.id),
        citedEdgeIds: edges
          .filter((e) => e.id === 'REL-01' || e.id === 'REL-06' || e.id === 'REL-07')
          .map((e) => e.id),
      },
    ],
  };
}

export function formatArtifactMarkdownForLocale(
  state: StudioState,
  artifact: GeneratedArtifact,
  locale: AppLocale,
  options?: { includeAllDiscovered?: boolean },
): string {
  if (locale === 'zh') {
    return formatArtifactAsMarkdown(state, artifact, options);
  }
  const activeGraph = deriveKnowledgeGraph(state, Boolean(options?.includeAllDiscovered));
  const edgeMap = new Map(activeGraph.edges.map((e) => [e.id, e]));
  const nodeMap = new Map(activeGraph.nodes.map((n) => [n.id, n]));
  const sliceMap = new Map(state.slices.map((sl) => [sl.id, sl]));

  const lines: string[] = [`# ${artifact.title}`, '', `> ${artifact.subtitle}`, ''];
  for (const sec of artifact.sections) {
    lines.push(`## ${sec.heading}`, '', sec.body, '');
    const traceParts: string[] = [];
    for (const eid of sec.citedEdgeIds) {
      const edge = edgeMap.get(eid);
      if (edge) {
        const sliceRefs = edge.sliceIds
          .map((sid) => {
            const sl = sliceMap.get(sid);
            return sl ? `${sl.id} (${sl.locator})` : sid;
          })
          .join(', ');
        traceParts.push(
          `- **${edge.id}**: ${edge.fromName} \`${edge.relationName}\` ${edge.toName}${
            sliceRefs ? ` — *${sliceRefs}*` : ''
          }`,
        );
      }
    }
    if (traceParts.length === 0 && sec.citedNodeIds.length > 0) {
      const nodeNames = sec.citedNodeIds
        .map((nid) => nodeMap.get(nid)?.name ?? nid)
        .join(', ');
      traceParts.push(`- **Cited Entities**: ${nodeNames}`);
    }
    if (traceParts.length > 0) {
      lines.push('**Graph Provenance:**', ...traceParts, '');
    }
  }
  return lines.join('\n').trim() + '\n';
}

export function localizeProjectsForLocale<
  T extends { id: string; title: string; description?: string; isCase04Seed?: boolean },
>(projects: ReadonlyArray<T>, locale: AppLocale): T[] {
  if (locale === 'zh') return [...projects];
  return projects.map((p) => {
    const isSeed = p.isCase04Seed === true || p.id === CASE_04_PROJECT_ID;
    if (!isSeed) return p;
    const nextTitle = p.title === CASE_DOSSIER_TITLE ? CASE_04_EN_PROJECT_TITLE : p.title;
    const nextDescription =
      typeof p.description === 'string' && /案例 #04|东巷/.test(p.description)
        ? CASE_04_EN_PROJECT_DESCRIPTION
        : p.description;
    if (nextTitle === p.title && nextDescription === p.description) {
      return p;
    }
    return {
      ...p,
      title: nextTitle,
      ...(typeof p.description === 'string' ? { description: nextDescription } : {}),
    };
  });
}

function localizeCase04EvidenceEn(state: StudioState): StudioState {
  const activeLensKeyRaw = state.activeLensId ?? state.activeLens;
  const lensKey: 'balanced' | 'safety' | 'audit' =
    activeLensKeyRaw === 'safety' || activeLensKeyRaw === 'audit'
      ? activeLensKeyRaw
      : 'balanced';

  const projectTitle =
    !state.projectTitle || state.projectTitle === CASE_DOSSIER_TITLE
      ? CASE_04_EN_PROJECT_TITLE
      : state.projectTitle;
  const caseDossierTitle =
    !state.caseDossierTitle || state.caseDossierTitle === CASE_DOSSIER_TITLE
      ? CASE_04_EN_PROJECT_TITLE
      : state.caseDossierTitle;

  const enThemeBySlug = new Map(CASE_04_EN_THEMES.map((t) => [t.slug, t]));
  const projectThemes = state.projectThemes?.map((t) => {
    const enT = enThemeBySlug.get(t.slug);
    const zhT = ZH_SEED_THEMES_BY_SLUG.get(t.slug);
    if (!enT) return t;
    if (zhT && t.label !== zhT.label) return t;
    return {
      ...t,
      label: enT.label,
      takeaway: !zhT || t.takeaway === zhT.takeaway ? enT.takeaway : t.takeaway,
      description:
        !zhT || t.description === zhT.description ? enT.description : t.description,
    };
  });

  const lenses = state.lenses?.map(localizeLensItemEn);
  const entityTypes = state.entityTypes.map((et) => localizeEntityTypeEn(et, lensKey));
  const relationTypes = state.relationTypes.map((rt) => localizeRelationTypeEn(rt, lensKey));

  const canonicalNodes = (state.canonicalNodes ?? CASE_04_INITIAL_NODES).map((node) => {
    const enNode = CASE_04_EN_NODES_MAP[node.id];
    const zhNode = ZH_SEED_NODES_BY_ID.get(node.id);
    if (!enNode) return node;
    if (zhNode && node.canonicalName !== zhNode.canonicalName) {
      return node;
    }
    return {
      ...node,
      canonicalName: enNode.canonicalName,
      aliases: enNode.aliases ? [...enNode.aliases] : node.aliases,
      description:
        !zhNode || node.description === zhNode.description
          ? enNode.description
          : node.description,
    };
  });

  const nodeEnNameById = new Map(canonicalNodes.map((n) => [n.id, n.canonicalName]));

  const mentions = state.mentions.map((m) => {
    const enM = CASE_04_EN_MENTIONS_MAP[m.id];
    const zhM = ZH_SEED_MENTIONS_BY_ID.get(m.id);
    const resolvedCanonicalName = nodeEnNameById.get(m.canonicalNodeId) ?? m.canonicalName;
    if (!enM) {
      return resolvedCanonicalName !== m.canonicalName
        ? { ...m, canonicalName: resolvedCanonicalName }
        : m;
    }
    if (zhM && m.excerpt !== zhM.excerpt) {
      return { ...m, canonicalName: resolvedCanonicalName };
    }
    return {
      ...m,
      canonicalName: resolvedCanonicalName,
      locator: enM.locator,
      excerpt: enM.excerpt,
      rationale: enM.rationale,
    };
  });

  const relations = state.relations.map((r) => {
    const enNote = CASE_04_EN_RELATIONS_NOTES[r.id];
    const zhR = ZH_SEED_RELATIONS_BY_ID.get(r.id);
    if (!enNote) return r;
    if (zhR && r.evidenceNote !== zhR.evidenceNote) return r;
    return {
      ...r,
      evidenceNote: enNote,
    };
  });

  return {
    ...state,
    projectTitle,
    caseDossierTitle,
    curateSignalFilterId:
      toLocalizedCase04SignalId(state.curateSignalFilterId, 'en') ?? null,
    sources: state.sources.map(localizeSourceEn),
    slices: state.slices.map(localizeSliceEn),
    projectThemes,
    lenses,
    entityTypes,
    relationTypes,
    canonicalNodes,
    mentions,
    relations,
  };
}

// The bundled v1 was written against the original, verified-only graph.
// Keep its translation and Markdown independent of live filters, edits and later imports.
let seedReports: { zh: GeneratedArtifact; en: GeneratedArtifact; markdown: string } | undefined;

function getSeedReportTranslations() {
  if (!seedReports) {
    const original = createInitialStudioState();
    const snapshot = localizeCase04EvidenceEn(original);
    const en = synthesizeDeliverableForLocale(snapshot, 'framework', 'en', undefined, false)!;
    seedReports = {
      zh: original.generatedArtifact!,
      en,
      markdown: formatArtifactMarkdownForLocale(snapshot, en, 'en'),
    };
  }
  return seedReports;
}

function matchesReportText(art: GeneratedArtifact, original: GeneratedArtifact): boolean {
  return (
    art.kind === original.kind &&
    art.title === original.title &&
    art.subtitle === original.subtitle &&
    art.sections.length === original.sections.length &&
    art.sections.every((sec, idx) => {
      const source = original.sections[idx];
      return (
        sec.heading === source.heading &&
        sec.takeaway === source.takeaway &&
        sec.body === source.body
      );
    })
  );
}

export function isUnmodifiedCase04SeedArtifact(
  art: GeneratedArtifact | null | undefined,
): art is GeneratedArtifact {
  return (
    !!art &&
    (!art.id || art.id === 'ART-CASE04-V1') &&
    (art.versionNo ?? 1) === 1 &&
    matchesReportText(art, getSeedReportTranslations().zh)
  );
}

export function localizeStudioStateForLocale(
  state: StudioState,
  locale: AppLocale,
): StudioState {
  const isSample = state.isCase04Seed ?? (state.projectId === CASE_04_PROJECT_ID);
  if (!isSample) return state;

  const welcome = INITIAL_AGENT_MESSAGES[0];
  const agentMessages = state.agentMessages.map((msg) => {
    if (msg.role !== 'agent' || msg.id !== welcome.id || msg.text !== welcome.text) return msg;
    const text = locale === 'en'
      ? CASE_04_EN_MSG_01_TEXT
      : '你好，我是 Sidekick。当前示例项目已汇总 5 份多模态研究资料（共 11 条研究摘录），涵盖文档、音频、照片与视频。你可以直接让我筛选冲突摘录、切换本体透镜，或在知识图谱中高亮待查张力并起草研究简报。';
    return { ...msg, text };
  });
  if (locale === 'zh') {
    return {
      ...state,
      agentMessages,
      sources: state.sources.map((src) => ({
        ...src,
        shortTitle: sampleShortTitle(src, locale),
      })),
    };
  }

  const localized = localizeCase04EvidenceEn(state);
  // A sample added after another project may have namespaced excerpt IDs.
  const storedIds = new Map(state.slices.map((sl) => [case04TemplateId(sl.id), sl.id]));
  const restoreIds = (text: string) =>
    text.replace(/\bSLC-\d+\b/g, (id) => storedIds.get(id) ?? id);
  const localizeReport = (art: GeneratedArtifact): GeneratedArtifact => {
    if (!isUnmodifiedCase04SeedArtifact(art)) return art;
    const { en, markdown } = getSeedReportTranslations();
    return {
      ...art,
      versionNo: art.versionNo ?? 1,
      title: en.title,
      subtitle: en.subtitle,
      sections: art.sections.map((sec, idx) => {
        const { heading, takeaway, body } = en.sections[idx];
        return { ...sec, heading, takeaway, body: restoreIds(body) };
      }),
      evidenceGaps: art.evidenceGaps.map((gap) => {
        const translation = en.evidenceGaps.find((g) => g.id === gap.id);
        return translation ? { ...gap, label: translation.label, detail: translation.detail } : gap;
      }),
      markdownContent: restoreIds(markdown),
    };
  };

  // The offline simulator also produces unversioned live previews. Translate
  // only a matching built-in preview, never a saved report or a user's edit.
  const localizeCurrent = (art: GeneratedArtifact | null | undefined) => {
    if (!art) return null;
    if (
      !art.id && !art.versionNo && !art.markdownContent && art.kind !== 'custom' &&
      !matchesReportText(art, getSeedReportTranslations().zh) &&
      matchesReportText(art, generateArtifactFromKG(state, art.kind))
    ) {
      return synthesizeDeliverableForLocale(localized, art.kind, 'en', undefined, false);
    }
    return localizeReport(art);
  };
  const generated = localizeCurrent(state.generatedArtifact);
  const latest = state.latestArtifact === state.generatedArtifact
    ? generated
    : localizeCurrent(state.latestArtifact);

  return {
    ...localized,
    agentMessages,
    artifactHistory: state.artifactHistory?.map(localizeReport),
    generatedArtifact: generated,
    latestArtifact: latest,
  };
}

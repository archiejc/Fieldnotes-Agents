import zlib from 'node:zlib';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { computeDeterministicTextEmbedding768 } from '../db/seedCase04';

export function buildValidPdfBuffer(): Buffer {
  const pdf = [
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R >> endobj',
    '4 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj',
    '5 0 obj << /Length 64 >> stream',
    'BT /F1 12 Tf 72 720 Td (East Alley Lamp #07 Relay R-04 1.8 lux) Tj ET',
    'endstream endobj',
    'xref',
    '0 6',
    '0000000000 65535 f ',
    'trailer << /Size 6 /Root 1 0 R >>',
    'startxref',
    '316',
    '%%EOF',
  ].join('\n');
  return Buffer.from(pdf, 'utf8');
}

export function buildValidWavBuffer(durationSec = 2, sampleRate = 8000): Buffer {
  const numSamples = sampleRate * durationSec;
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < numSamples; i++) {
    const sec = i / sampleRate;
    const amp = sec >= 0.5 && sec < 1.5 ? 22000 : 800;
    const sample = Math.round(amp * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

export function buildValidPngBuffer(): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(8, 0); // width 8
  ihdr.writeUInt32BE(8, 4); // height 8
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rawScanlines = Buffer.alloc(8 * (1 + 8 * 3), 0);
  for (let y = 0; y < 8; y++) {
    const rowStart = y * 25;
    rawScanlines[rowStart] = 0; // filter none
    for (let x = 0; x < 8; x++) {
      rawScanlines[rowStart + 1 + x * 3] = 40 + x * 20;
      rawScanlines[rowStart + 2 + x * 3] = 90 + y * 15;
      rawScanlines[rowStart + 3 + x * 3] = 160;
    }
  }
  const idat = zlib.deflateSync(rawScanlines);

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function buildValidMp4Buffer(payloadBytes = 8192): Buffer {
  // Valid ISO BMFF ftyp + moov + mdat container for Range & parser verification
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(24, 0);
  ftyp.write('ftyp', 4, 'ascii');
  ftyp.write('isom', 8, 'ascii');
  ftyp.writeUInt32BE(0x200, 12);
  ftyp.write('isom', 16, 'ascii');
  ftyp.write('mp41', 20, 'ascii');

  const mdatSize = 8 + payloadBytes;
  const mdat = Buffer.alloc(mdatSize);
  mdat.writeUInt32BE(mdatSize, 0);
  mdat.write('mdat', 4, 'ascii');
  for (let i = 8; i < mdatSize; i++) {
    mdat[i] = i % 251;
  }

  return Buffer.concat([ftyp, mdat]);
}

export function buildFakePeExeBuffer(): Buffer {
  const buf = Buffer.alloc(128, 0);
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  buf.write('This program cannot be run in DOS mode.', 16, 'ascii');
  return buf;
}

export interface MockOpenAiControlState {
  delayMs: number;
  injectHallucinatedCitations: boolean;
  deliverableSynthesisCalls?: number;
  chatCallCount: number;
  embedCallCount: number;
  lastSchemaNames: string[];
}

export interface MockOpenAiServerHandle {
  baseUrl: string;
  state: MockOpenAiControlState;
  close(): Promise<void>;
}

function extractUserMessageText(messages: unknown): string {
  if (!Array.isArray(messages)) return '';
  const parts: string[] = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = (msg as { role?: unknown }).role;
    const content = (msg as { content?: unknown }).content;
    if (role !== 'user') continue;
    if (typeof content === 'string') {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const item of content) {
        if (
          item &&
          typeof item === 'object' &&
          typeof (item as { text?: unknown }).text === 'string'
        ) {
          parts.push((item as { text: string }).text);
        }
      }
    }
  }
  return parts.join('\n');
}

function parseBracketIdsWithPrefix(text: string, re: RegExp): string[] {
  const matches: string[] = [];
  let m: RegExpExecArray | null;
  const globalRe = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  while ((m = globalRe.exec(text)) !== null) {
    if (m[1] && !matches.includes(m[1])) {
      matches.push(m[1]);
    }
  }
  return matches;
}

function buildMockStructuredPayload(
  schemaName: string,
  userText: string,
  state: MockOpenAiControlState,
): unknown {
  switch (schemaName) {
    case 'gemini_modality_parse': {
      const modMatch = userText.match(/^Modality:\s*(audio|image|video|document)/im);
      const declaredMod = modMatch ? modMatch[1]!.toLowerCase() : '';
      const lower = userText.toLowerCase();
      if (declaredMod === 'audio' || (!declaredMod && (lower.includes('.wav') || lower.includes('.mp3')))) {
        return {
          summary: 'Nighttime field interview recording documenting Relay R-04 hum and Lamp #07 flicker.',
          meta: 'WAV · 2.0s · Mono',
          dateRecorded: '2026-11-30',
          durationSec: 12,
          anchors: [
            {
              anchorKind: 'speaker_turn',
              pageNo: null,
              locator: '00:00–00:06',
              startSec: 0,
              endSec: 6,
              bbox: null,
              speaker: 'Resident Chen',
              rawText: 'Wall Relay Cabinet R-04 hums loudly right before Lamp #07 cuts out at 21:40.',
              markdownTable: null,
              latex: null,
              figureCaption: null,
              footnoteMarker: null,
              acousticEvent: null,
              scene: null,
            },
            {
              anchorKind: 'audio_event',
              pageNo: null,
              locator: '00:06–00:11',
              startSec: 6,
              endSec: 11,
              bbox: null,
              speaker: null,
              rawText: 'Audible 50 Hz relay contactor click and buzzing transient from Relay Cabinet R-04.',
              markdownTable: null,
              latex: null,
              figureCaption: null,
              footnoteMarker: null,
              acousticEvent: 'relay_buzz_50hz',
              scene: null,
            },
          ],
        };
      }
      if (declaredMod === 'image' || (!declaredMod && (lower.includes('.png') || lower.includes('.jpg')))) {
        return {
          summary: 'Close-up thermal and visual inspection photo of Relay Cabinet R-04.',
          meta: 'PNG · Field Photo',
          dateRecorded: '2026-11-30',
          durationSec: null,
          anchors: [
            {
              anchorKind: 'image_region',
              pageNo: null,
              locator: 'Region 01',
              startSec: null,
              endSec: null,
              bbox: { x: 18, y: 22, w: 42, h: 36 },
              speaker: null,
              rawText: 'Oxidized copper terminal lug inside Relay Cabinet R-04 showing thermal discoloration.',
              markdownTable: null,
              latex: null,
              figureCaption: 'Oxidized lug in R-04',
              footnoteMarker: null,
              acousticEvent: null,
              scene: null,
            },
          ],
        };
      }
      if (declaredMod === 'video' || (!declaredMod && (lower.includes('.mp4') || lower.includes('.webm')))) {
        return {
          summary: 'Fixed alley camera clip capturing Lamp #07 dropout and pedestrian detour.',
          meta: 'MP4 · 12s · 720p',
          dateRecorded: '2026-11-30',
          durationSec: 12,
          anchors: [
            {
              anchorKind: 'video_keyframe',
              pageNo: null,
              locator: '00:02–00:08',
              startSec: 2,
              endSec: 8,
              bbox: null,
              speaker: null,
              rawText: 'Pedestrians detour away from East Alley dark zone after Lamp #07 drops out.',
              markdownTable: null,
              latex: null,
              figureCaption: null,
              footnoteMarker: null,
              acousticEvent: null,
              scene: 'pedestrian-detour',
            },
            {
              anchorKind: 'audio_segment',
              pageNo: null,
              locator: '00:02–00:08',
              startSec: 2,
              endSec: 8,
              bbox: null,
              speaker: null,
              rawText: 'Ambient alley wind and distant relay contactor click at dropout moment.',
              markdownTable: null,
              latex: null,
              figureCaption: null,
              footnoteMarker: null,
              acousticEvent: 'contactor_click',
              scene: null,
            },
          ],
        };
      }
      // Default: PDF document with paragraph, table, and formula
      return {
        summary: 'Grid maintenance & lux audit report for East Alley Lamp #07 and Relay Cabinet R-04.',
        meta: 'PDF · 2 pages',
        dateRecorded: '2026-11-30',
        durationSec: null,
        anchors: [
          {
            anchorKind: 'paragraph',
            pageNo: 1,
            locator: 'Page 1 · Clause 2.1',
            startSec: null,
            endSec: null,
            bbox: null,
            speaker: null,
            rawText: 'Work order #WO-612 recorded Relay Cabinet R-04 inspection, yet Lamp #07 still drops to 1.8 lux.',
            markdownTable: null,
            latex: null,
            figureCaption: null,
            footnoteMarker: null,
            acousticEvent: null,
            scene: null,
          },
          {
            anchorKind: 'table',
            pageNo: 2,
            locator: 'Page 2 · Table 1',
            startSec: null,
            endSec: null,
            bbox: null,
            speaker: null,
            rawText: 'Measured illuminance comparison across East Alley poles.',
            markdownTable: '| Pole | Lux |\n| --- | --- |\n| Lamp #07 | 1.8 |\n| Lamp #08 | 14.2 |',
            latex: null,
            figureCaption: null,
            footnoteMarker: null,
            acousticEvent: null,
            scene: null,
          },
          {
            anchorKind: 'formula',
            pageNo: 2,
            locator: 'Page 2 · Eq. 1',
            startSec: null,
            endSec: null,
            bbox: null,
            speaker: null,
            rawText: 'Voltage drop threshold across corroded relay terminal.',
            markdownTable: null,
            latex: 'E_{\\min} = \\frac{\\Phi}{4 \\pi d^2} < 2.0\\text{ lux}',
            figureCaption: null,
            footnoteMarker: null,
            acousticEvent: null,
            scene: null,
          },
        ],
      };
    }

    case 'multimodal_slice_synthesis': {
      const anchorIds = parseBracketIdsWithPrefix(userText, /^\[([^\]]+)\]\s+kind=/gm);
      const chosenIds = anchorIds.length > 0 ? anchorIds : ['ANC-FALLBACK-1'];
      return {
        newThemes: [
          {
            slug: 'grid-hardware-audit',
            label: 'Grid Hardware Audit',
            takeaway: 'Relay Cabinet R-04 oxidation drives recurrent Lamp #07 voltage drop.',
            description: 'Hardware inspection measurements, lux tables, and acoustic relay transients.',
          },
        ],
        slices: chosenIds.map((anchorId, idx) => ({
          anchorId,
          method: 'Gemini Multimodal Slicer',
          headline:
            idx === 0
              ? 'Relay Cabinet R-04 Voltage Drop & Lamp #07 Blackout'
              : `Granular Evidence Slice #${idx + 1} (${anchorId})`,
          summary:
            'Empirical observation linking Relay Cabinet R-04 contact resistance to East Alley nighttime illumination drop.',
          fields: [
            { label: 'Asset', value: 'Relay Cabinet R-04' },
            { label: 'Fixture', value: 'Lamp #07' },
          ],
          signals: ['Relay R-04', 'Lamp #07', '#WO-612'],
          themeSlugs: ['grid-hardware-audit'],
          epistemicBoundary:
            'Observed on single night audit cycle; requires post-tightening verification.',
          rawQuote:
            'Relay Cabinet R-04 hums loudly right before Lamp #07 cuts out to 1.8 lux.',
          highlightSpan: 'Relay Cabinet R-04',
        })),
      };
    }

    case 'curation_scoper_plan': {
      const instrMatch = userText.match(/Researcher Instruction:\s*(.+)/i);
      const instr = (instrMatch?.[1] ?? userText).trim();
      if (/__E2E_ZERO_MATCH__/i.test(instr)) {
        return {
          mode: 'filter',
          modalities: null,
          sourceIds: null,
          excludeSourceIds: null,
          includeSourceIds: null,
          themeSlugs: null,
          signals: null,
          keywords: ['__NONEXISTENT_TOKEN_XYZ_999__'],
          semanticQuery: null,
          minSimilarity: 0.99,
          topK: null,
          rationale: 'Testing zero-match safeguard.',
        };
      }
      if (
        /(?:remove|drop|delete|exclude|dismiss|unfocus|hide)\s+[^.!?\n]{0,25}\bvideo\b|(?:删除|删掉|移除|剔除|排除|去掉)[^。！？\n]{0,12}视频|(?:把|将)[^。！？\n]{0,15}视频[^。！？\n]{0,10}(?:删除|删掉|移除|剔除|排除|忽略|去掉)/i.test(
          instr,
        )
      ) {
        return {
          mode: 'filter',
          modalities: /\baudio\b|音频/i.test(instr)
            ? ['audio']
            : ['document', 'audio', 'image'],
          sourceIds: null,
          excludeSourceIds: null,
          includeSourceIds: null,
          themeSlugs: null,
          signals: null,
          keywords: null,
          semanticQuery: null,
          minSimilarity: null,
          topK: null,
          rationale: 'Excluded video slices from Stage 01 scope.',
        };
      }
      if (
        /(?:remove|drop|delete|exclude|dismiss|unfocus|hide)\s+[^.!?\n]{0,25}\baudio\b|(?:删除|删掉|移除|剔除|排除|去掉)[^。！？\n]{0,12}音频|(?:把|将)[^。！？\n]{0,15}音频[^。！？\n]{0,10}(?:删除|删掉|移除|剔除|排除|忽略|去掉)/i.test(
          instr,
        )
      ) {
        return {
          mode: 'filter',
          modalities: /\b(?:pdf|document)\b|文档/i.test(instr)
            ? ['document']
            : ['document', 'image', 'video'],
          sourceIds: null,
          excludeSourceIds: null,
          includeSourceIds: null,
          themeSlugs: null,
          signals: null,
          keywords: null,
          semanticQuery: null,
          minSimilarity: null,
          topK: null,
          rationale: 'Excluded audio slices from Stage 01 scope.',
        };
      }
      if (/\bvideo\b|视频/i.test(instr)) {
        return {
          mode: 'filter',
          modalities: ['video'],
          sourceIds: null,
          excludeSourceIds: null,
          includeSourceIds: null,
          themeSlugs: null,
          signals: null,
          keywords: null,
          semanticQuery: null,
          minSimilarity: null,
          topK: null,
          rationale: 'Scoped Stage 01 slices to video modality.',
        };
      }
      if (
        /\b(?:only|focus)\b[^.!?\n]{0,25}\baudio\b|(?:只看|只保留|聚焦)[^。！？\n]{0,12}音频/i.test(
          instr,
        )
      ) {
        return {
          mode: 'filter',
          modalities: ['audio'],
          sourceIds: null,
          excludeSourceIds: null,
          includeSourceIds: null,
          themeSlugs: null,
          signals: null,
          keywords: null,
          semanticQuery: null,
          minSimilarity: null,
          topK: null,
          rationale: 'Scoped Stage 01 slices to audio modality.',
        };
      }
      return {
        mode: 'filter',
        modalities: null,
        sourceIds: null,
        excludeSourceIds: null,
        includeSourceIds: null,
        themeSlugs: null,
        signals: ['#WO-612'],
        keywords: ['WO-612', 'R-04', 'Relay'],
        semanticQuery: 'Relay R-04 work order #WO-612 repair tension',
        minSimilarity: 0.1,
        topK: 8,
        rationale: 'Focused hardware repair tension slices around #WO-612 and Relay R-04.',
      };
    }

    case 'ontology_induction': {
      return {
        sharedEntityTypes: [
          {
            key: 'infrastructure_asset',
            name: 'Infrastructure Asset',
            color: 'teal',
            description: 'Physical grid cabinets, relays, and luminaire poles.',
            examples: 'Relay Cabinet R-04, Lamp #07',
          },
          {
            key: 'maintenance_record',
            name: 'Maintenance Record',
            color: 'amber',
            description: 'Official dispatch tickets and inspection logs.',
            examples: 'Work Order #WO-612',
          },
          {
            key: 'social_actor',
            name: 'Social Actor',
            color: 'lapis',
            description: 'Nighttime pedestrians, residents, and field technicians.',
            examples: 'Resident Chen, Night Shift Commuters',
          },
          {
            key: 'spatial_zone',
            name: 'Spatial Zone',
            color: 'forest',
            description: 'Corridors and pedestrian passages affected by lighting.',
            examples: 'East Alley Dark Zone',
          },
        ],
        sharedRelationTypes: [
          {
            key: 'powers_or_controls',
            name: 'CONTROLS',
            label: 'controls',
            fromEntityKey: 'infrastructure_asset',
            toEntityKey: 'infrastructure_asset',
            description: 'Upstream switching or power feed link.',
            isSymmetric: false,
          },
          {
            key: 'documents_status',
            name: 'DOCUMENTS',
            label: 'documents',
            fromEntityKey: 'maintenance_record',
            toEntityKey: 'infrastructure_asset',
            description: 'Maintenance record asserting asset condition.',
            isSymmetric: false,
          },
          {
            key: 'impacts_mobility_in',
            name: 'IMPACTS_MOBILITY',
            label: 'impacts mobility in',
            fromEntityKey: 'infrastructure_asset',
            toEntityKey: 'spatial_zone',
            description: 'Lighting failure altering corridor usability.',
            isSymmetric: false,
          },
          {
            key: 'navigates_zone',
            name: 'NAVIGATES',
            label: 'navigates',
            fromEntityKey: 'social_actor',
            toEntityKey: 'spatial_zone',
            description: 'Pedestrian movement or detour across corridor.',
            isSymmetric: false,
          },
        ],
        lenses: [
          {
            slug: 'socio-technical-system',
            name: 'Socio-Technical System',
            shortLabel: 'Socio-Tech',
            tagline: 'Bridges hardware switching faults, official logs, and pedestrian detours.',
            description: 'Full socio-technical synthesis across infrastructure, logs, actors, and space.',
            entityMemberships: [
              {
                entityKey: 'infrastructure_asset',
                overrideName: null,
                overrideDescription: null,
                overrideExamples: null,
              },
              {
                entityKey: 'maintenance_record',
                overrideName: null,
                overrideDescription: null,
                overrideExamples: null,
              },
              {
                entityKey: 'social_actor',
                overrideName: null,
                overrideDescription: null,
                overrideExamples: null,
              },
              {
                entityKey: 'spatial_zone',
                overrideName: null,
                overrideDescription: null,
                overrideExamples: null,
              },
            ],
            relationMemberships: [
              {
                relationKey: 'powers_or_controls',
                overrideName: null,
                overrideLabel: null,
                overrideDescription: null,
              },
              {
                relationKey: 'documents_status',
                overrideName: null,
                overrideLabel: null,
                overrideDescription: null,
              },
              {
                relationKey: 'impacts_mobility_in',
                overrideName: null,
                overrideLabel: null,
                overrideDescription: null,
              },
              {
                relationKey: 'navigates_zone',
                overrideName: null,
                overrideLabel: null,
                overrideDescription: null,
              },
            ],
          },
          {
            slug: 'nighttime-mobility-safety',
            name: 'Nighttime Mobility & Safety',
            shortLabel: 'Mobility',
            tagline: 'Centers resident perception and dark-zone detour behavior.',
            description: 'Focuses on actors, spatial corridors, and luminaire reliability.',
            entityMemberships: [
              {
                entityKey: 'social_actor',
                overrideName: 'Alley Pedestrian',
                overrideDescription: null,
                overrideExamples: null,
              },
              {
                entityKey: 'spatial_zone',
                overrideName: 'Mobility Corridor',
                overrideDescription: null,
                overrideExamples: null,
              },
              {
                entityKey: 'infrastructure_asset',
                overrideName: null,
                overrideDescription: null,
                overrideExamples: null,
              },
            ],
            relationMemberships: [
              {
                relationKey: 'navigates_zone',
                overrideName: null,
                overrideLabel: 'detours around',
                overrideDescription: null,
              },
              {
                relationKey: 'impacts_mobility_in',
                overrideName: null,
                overrideLabel: null,
                overrideDescription: null,
              },
            ],
          },
          {
            slug: 'grid-hardware-chain',
            name: 'Grid Hardware & Audit Chain',
            shortLabel: 'Hardware',
            tagline: 'Tracks physical relay fault propagation against work-order records.',
            description: 'Centers electrical assets and maintenance documentation.',
            entityMemberships: [
              {
                entityKey: 'infrastructure_asset',
                overrideName: 'Grid Component',
                overrideDescription: null,
                overrideExamples: null,
              },
              {
                entityKey: 'maintenance_record',
                overrideName: 'Audit Ticket',
                overrideDescription: null,
                overrideExamples: null,
              },
            ],
            relationMemberships: [
              {
                relationKey: 'powers_or_controls',
                overrideName: null,
                overrideLabel: 'feeds circuit',
                overrideDescription: null,
              },
              {
                relationKey: 'documents_status',
                overrideName: null,
                overrideLabel: null,
                overrideDescription: null,
              },
            ],
          },
        ],
        recommendedActiveLensSlug: 'socio-technical-system',
        replyText:
          'Induced 3 complementary research lenses over a shared 4-entity, 4-relation ontology pool.',
      };
    }

    case 'ontology_evolution': {
      const entityIds = parseBracketIdsWithPrefix(
        userText,
        /^-\s+\[([^\]]+)\]\s+[^(]+\((?:teal|lapis|amber|crimson|plum|forest)\):/gm,
      );
      const firstExistingEntity = entityIds[0] ?? 'community_trust';
      const reqMatch = userText.match(/Researcher Evolution Request:\s*(.+)/i);
      const reqLine = reqMatch?.[1] ?? 'Community Trust';
      const customName = /municipal\s+audit/i.test(reqLine)
        ? 'Municipal Audit'
        : /field\s+report/i.test(reqLine)
          ? 'Field Report'
          : /community\s+trust/i.test(reqLine)
            ? 'Community Trust'
            : 'Governance Feedback';
      const customKey = customName.toLowerCase().replace(/[^a-z0-9]+/g, '_');

      return {
        newEntityTypes: [
          {
            key: customKey,
            name: customName,
            color: 'plum',
            description: `Custom analytical dimension for ${customName}.`,
            examples: 'Resident confidence in municipal repair closure',
          },
        ],
        newRelationTypes: [
          {
            name: 'ERODES_TRUST',
            label: 'erodes',
            fromRef: firstExistingEntity,
            toRef: customKey,
            description: `Links recurring infrastructure issues to ${customName}.`,
            isSymmetric: false,
          },
        ],
        replyText: `Evolved ontology with custom dimension "${customName}" and relation "ERODES_TRUST".`,
      };
    }

    case 'kg_extraction_batch': {
      const sliceIds = parseBracketIdsWithPrefix(userText, /^-\s+Slice\s+\[([^\]]+)\]/gm);
      const entityTypeIds = parseBracketIdsWithPrefix(
        userText.split('Target Relation Types')[0] ?? userText,
        /^-\s+\[([^\]]+)\]\s+/gm,
      );
      const relLines = Array.from(
        userText.matchAll(
          /^-\s+\[([^\]]+)\]\s+([^\s(]+)\s+\("([^"]+)"\):\s+([^\s]+)\s+->\s+([^\s]+)$/gm,
        ),
      );

      const s0 = sliceIds[0] ?? 'SLC-01';
      const s1 = sliceIds[1] ?? s0;
      const et0 = entityTypeIds[0] ?? 'ET-ASSET';
      const et1 = entityTypeIds[1] ?? et0;

      const isIncremental = /Extraction Mode:\s*incremental/i.test(userText);
      if (isIncremental) {
        const rel = relLines[0];
        const fromEt = rel?.[4] ?? et0;
        const toEt = rel?.[5] ?? et0;
        return {
          mentions: [
            {
              mentionTempId: 'm_inc_1',
              sliceId: s0,
              surfaceName: 'Resident Repair Confidence',
              canonicalName: 'Resident Repair Confidence',
              aliases: ['Alley Trust Index'],
              entityTypeId: toEt,
              matchedExistingNodeId: null,
              description: 'Community trust level regarding municipal lighting repairs.',
              excerpt: 'Residents doubt #WO-612 closure because Lamp #07 still drops out.',
              confidence: 0.9,
              rationale: 'Extracted for custom dimension backfill.',
            },
            {
              mentionTempId: 'm_inc_2',
              sliceId: s0,
              surfaceName: 'Relay Cabinet R-04',
              canonicalName: 'Relay Cabinet R-04',
              aliases: ['Wall Relay Cabinet R-04'],
              entityTypeId: fromEt,
              matchedExistingNodeId: null,
              description: 'Primary wall-mounted relay cabinet in East Alley.',
              excerpt: 'Relay Cabinet R-04 hums before Lamp #07 drops out.',
              confidence: 0.93,
              rationale: 'Anchor endpoint for incremental relation.',
            },
          ],
          observedTriples: rel
            ? [
                {
                  fromRef: 'm_inc_2',
                  toRef: 'm_inc_1',
                  relationTypeId: rel[1]!,
                  sliceIds: [s0],
                  evidenceNote: 'Unresolved Relay R-04 fault erodes resident repair confidence.',
                  confidence: 0.88,
                },
              ]
            : [],
        };
      }

      const firstRel = relLines[0];
      const relFromType = firstRel?.[4] ?? et0;
      const relToType = firstRel?.[5] ?? et1;

      return {
        mentions: [
          {
            mentionTempId: 'm_1',
            sliceId: s0,
            surfaceName: 'Relay Cabinet R-04',
            canonicalName: 'Relay Cabinet R-04',
            aliases: ['Wall Relay Cabinet R-04'],
            entityTypeId: relFromType,
            matchedExistingNodeId: null,
            description: 'Switching relay cabinet feeding East Alley luminaires.',
            excerpt: 'Relay Cabinet R-04 hums loudly before Lamp #07 cuts out.',
            confidence: 0.95,
            rationale: 'Grounded hardware entity in focused slice.',
          },
          {
            mentionTempId: 'm_1_alias',
            sliceId: s1,
            surfaceName: 'Wall Relay Cabinet R-04',
            canonicalName: 'Relay Cabinet R-04',
            aliases: ['Relay Cabinet R-04'],
            entityTypeId: relFromType,
            matchedExistingNodeId: null,
            description: 'Cross-modal alias mention of Relay Cabinet R-04.',
            excerpt: 'Wall Relay Cabinet R-04 shows oxidized copper lug.',
            confidence: 0.92,
            rationale: 'Co-referent hardware asset across modalities.',
          },
          {
            mentionTempId: 'm_2',
            sliceId: s0,
            surfaceName: 'Lamp #07',
            canonicalName: 'Lamp #07',
            aliases: ['East Alley Pole #07'],
            entityTypeId: relToType,
            matchedExistingNodeId: null,
            description: 'Mid-corridor luminaire dropping to 1.8 lux.',
            excerpt: 'Lamp #07 drops to 1.8 lux during peak evening footfall.',
            confidence: 0.94,
            rationale: 'Downstream luminaire in focused slice.',
          },
        ],
        observedTriples: firstRel
          ? [
              {
                fromRef: 'm_1',
                toRef: 'm_2',
                relationTypeId: firstRel[1]!,
                sliceIds: [s0],
                evidenceNote: 'Relay Cabinet R-04 feeds and switches Lamp #07.',
                confidence: 0.91,
              },
            ]
          : [],
      };
    }

    case 'epistemic_audit': {
      const nodeSection =
        userText.split('Governed Canonical Nodes')[1]?.split('Available Directed Relation Types')[0] ??
        '';
      const nodeLines = Array.from(
        nodeSection.matchAll(/^-\s+\[([^\]]+)\]\s+"([^"]+)"\s+\(type=([^,)]+)/gm),
      );
      const relSection =
        userText
          .split('Available Directed Relation Types')[1]
          ?.split('Existing Governed Edges')[0] ?? '';
      const relLines = Array.from(
        relSection.matchAll(
          /^-\s+\[([^\]]+)\]\s+[^\s(]+\s+\("[^"]+"\):\s+([^\s]+)\s+->\s+([^\s[]+)/gm,
        ),
      );
      const sliceSection = userText.split('Focused Empirical Slices')[1] ?? '';
      const sliceIds = parseBracketIdsWithPrefix(sliceSection, /^-\s+\[([^\]]+)\]/gm);
      const validSliceId = sliceIds[0] ?? 'SLC-01';

      const inferredTriples: Array<{
        edgeNature: 'tension' | 'hypothesis';
        fromNodeId: string;
        toNodeId: string;
        relationTypeId: string;
        sliceIds: string[];
        evidenceNote: string;
        judgmentReason: string;
        confidence: number;
      }> = [];

      for (const rel of relLines) {
        const relId = rel[1]!;
        const fromType = rel[2]!;
        const toType = rel[3]!;
        const fromNode = nodeLines.find((n) => n[3] === fromType);
        const toNode = nodeLines.find(
          (n) => n[3] === toType && n[1] !== fromNode?.[1],
        );
        if (fromNode && toNode) {
          inferredTriples.push({
            edgeNature: inferredTriples.length === 0 ? 'hypothesis' : 'tension',
            fromNodeId: fromNode[1]!,
            toNodeId: toNode[1]!,
            relationTypeId: relId,
            sliceIds: [validSliceId],
            evidenceNote: `Provisional cross-source epistemic lead between ${fromNode[2]} and ${toNode[2]}.`,
            judgmentReason:
              'Field audio and lux measurements align temporally, awaiting post-maintenance verification.',
            confidence: 0.78,
          });
          if (inferredTriples.length >= 2) break;
        }
      }

      return {
        inferredTriples,
        isolatedClaimNodeIds: nodeLines[0] ? [nodeLines[0][1]!] : [],
        brokenChainNotes: [
          'Thermal oxidation inside Relay R-04 lacks post-repair torque log confirmation.',
        ],
        evidenceGaps: [
          {
            gapKind: 'broken_chain',
            label: 'Collect Post-Repair Lux Verification',
            detail: 'Upload follow-up lux meter reading after Relay R-04 terminal maintenance.',
            actionType: 'open_add_source',
            suggestedPresetId: null,
            relatedNodeOrEdgeId: nodeLines[0]?.[1] ?? null,
          },
        ],
        replyText:
          'Completed epistemic audit across governed graph: surfaced cross-source leads and field evidence gaps.',
      };
    }

    case 'graph_governance_plan': {
      const cmdMatch = userText.match(/Researcher Command:\s*(.+)/i);
      const rawCmd = (cmdMatch?.[1] ?? '').trim();
      const selectedIdMatch = userText.match(/^Selected Graph Item ID:\s*(.+)$/m);
      const rawSelectedId = (selectedIdMatch?.[1] ?? '').trim();
      const selectedItemId =
        rawSelectedId && rawSelectedId !== 'null' ? rawSelectedId : null;

      let hintObj: Record<string, unknown> | null = null;
      const explicitHintMatch = userText.match(/^Explicit Hint:\s*(\{.+\})$/m);
      if (explicitHintMatch?.[1]) {
        try {
          const parsed: unknown = JSON.parse(explicitHintMatch[1]);
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            hintObj = parsed as Record<string, unknown>;
          }
        } catch {
          hintObj = null;
        }
      }

      const inlineTargetMatch = rawCmd.match(
        /\[Explicit governance target:\s*operation=([^,\]]*),\s*targetId=([^\]]*)\]/i,
      );
      const inlineTargetId = (inlineTargetMatch?.[2] ?? '').trim() || null;
      const rawStrippedCmd = rawCmd
        .replace(/\[Explicit governance target:[^\]]*\]/gi, '')
        .trim();
      let cleanedCmd = rawStrippedCmd
        .replace(
          /^(?:(?:(?:please|now)\s{1,4})?(?:(?:can|could|would|will)\s{1,4}you\s{1,4}(?:please\s{1,4})?)?(?:under|within|in|using|use|with|according\s{1,4}to)\s{1,4}(?:(?:the|this|our)\s{1,4})?[^,\n.!?]{1,44}?\blens(?:es)?(?:\s{0,4},\s{0,4}|\s{1,4}to\s{1,4}(?=(?:please|help|can|could|would|will|rename|relabel|retype|reclassify|delete|remove|drop|dismiss|reject|merge|combine|unify|promote|confirm|solidify|verify|mark|set|change|update|convert|link|connect|add|create|build)\b)|\s{1,4}(?=(?:please|help|can|could|would|will|rename|relabel|retype|reclassify|delete|remove|drop|dismiss|reject|merge|combine|unify|promote|confirm|solidify|verify|mark|set|change|update|convert|link|connect|add|create|build)\b)))/i,
          '',
        )
        .replace(
          /^(?:(?:请(?:问)?\s{0,2})?(?:(?:现在|先)\s{0,2})?(?:(?:能否|可以|能不能|麻烦)\s{0,2})?(?:请\s{0,2})?(?:(?:帮我|替我|帮我们)\s{0,2})?)(?:在[^\n，,。！？]{1,24}?(?:视角|透镜)(?:下|中|里|内)[，,\s]{0,4}|(?:使用|利用|用|结合|基于|通过)(?:当前|现有|本)?(?:的)?[^\n，,。！？]{0,20}?(?:视角|透镜)(?:下|中|里|内)?[，,\s]{0,4}(?:来|去)?\s{0,4})(?:(?:请(?:问)?\s{0,2})?(?:(?:现在|先)\s{0,2})?(?:(?:能否|可以|能不能|麻烦)\s{0,2})?(?:请\s{0,2})?(?:(?:帮我|替我|帮我们)\s{0,2})?)?/,
          '',
        )
        .trim();
      let cmdTailStart = Math.max(0, cleanedCmd.length - 120);
      if (cmdTailStart > 0) {
        const tailCode = cleanedCmd.charCodeAt(cmdTailStart);
        if (tailCode >= 0xdc00 && tailCode <= 0xdfff) {
          cmdTailStart -= 1;
        }
      }
      const cmdPrefix = cleanedCmd.slice(0, cmdTailStart);
      let cmdTail = cleanedCmd.slice(cmdTailStart);
      let cmdEndIdx = cmdTail.length;
      while (cmdEndIdx > 0 && '.!?。！？'.includes(cmdTail[cmdEndIdx - 1]!)) {
        cmdEndIdx--;
      }
      cmdTail = cmdTail
        .slice(0, cmdEndIdx)
        .trimEnd()
        .replace(
          /(?:^|[^\s])\s{1,4}(?:(?:under|within|according\s{1,4}to)\s{1,4}(?:(?:the|this|our)\s{1,4})?|(?:in|for|using|with)\s{1,4}(?:the|this|our|current|active|existing)\s{1,4})[^.!?\n]{0,40}?\blens(?:es)?$/i,
          (m) => (m.startsWith(' ') || m.startsWith('\t') ? '' : m[0]!),
        )
        .replace(
          /[，,\s（(]{0,4}(?:在[^\n。！？.!?）)]{1,24}?(?:视角|透镜)(?:下|中|里|内)|(?:使用|用|结合|基于)(?:当前|现有|本)?[^\n。！？.!?）)]{0,20}?(?:视角|透镜))[）)]?$/,
          '',
        )
        .trimEnd();
      cleanedCmd = `${cmdPrefix}${cmdTail}`.trim();
      const cmd = cleanedCmd.length > 0 ? cleanedCmd : rawStrippedCmd;

      const knownNodeIds = new Set(
        Array.from(userText.matchAll(/^-\s+\[([^\]]+)\]\s+"([^"]+)"/gm)).map(
          (m) => m[1]!,
        ),
      );
      const knownEdgeIds = new Set(
        Array.from(
          userText.matchAll(
            /^-\s+\[([^\]]+)\]\s+\((?:observed|tension|hypothesis),/gm,
          ),
        ).map((m) => m[1]!),
      );
      const isEdgeLikeId = (id: string): boolean =>
        knownEdgeIds.has(id) || /^(?:REL|TR)-/i.test(id);
      const isNodeLikeId = (id: string): boolean =>
        knownNodeIds.has(id) || (!isEdgeLikeId(id) && id.length > 0);

      const hintTargetNodeId =
        (typeof hintObj?.targetNodeId === 'string' && hintObj.targetNodeId.trim()) ||
        (inlineTargetId && isNodeLikeId(inlineTargetId) ? inlineTargetId : null) ||
        (selectedItemId && isNodeLikeId(selectedItemId) ? selectedItemId : null);
      const hintTargetEdgeId =
        (typeof hintObj?.targetEdgeId === 'string' && hintObj.targetEdgeId.trim()) ||
        (inlineTargetId && isEdgeLikeId(inlineTargetId) ? inlineTargetId : null) ||
        (selectedItemId && isEdgeLikeId(selectedItemId) && !knownNodeIds.has(selectedItemId)
          ? selectedItemId
          : null);

      if (/ambiguous|nonexistent-node-xyz|不存在的节点/i.test(cmd)) {
        return {
          needsClarification: true,
          clarificationQuestion:
            'Could you clarify which canonical node or relation in the graph you would like to update?',
          operations: [],
          replyText:
            'Could you clarify which canonical node or relation in the graph you would like to update?',
        };
      }

      const resolveMockEntityType = (rawNewTypePhrase: string): string => {
        const allTypePairs = Array.from(
          userText.matchAll(/([A-Za-z0-9_-]+):"([^"]+)"/g),
        );
        const bareTarget = rawNewTypePhrase
          .toLowerCase()
          .replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
        const matchedEntityType =
          allTypePairs.find(([_, id, name]) => {
            if (!/^et[-_]/i.test(id!)) return false;
            const bareName = name!
              .toLowerCase()
              .replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
            return (
              id!.toLowerCase() === rawNewTypePhrase.toLowerCase() ||
              bareName === bareTarget ||
              (bareTarget.length >= 3 &&
                (bareName.includes(bareTarget) || bareTarget.includes(bareName))) ||
              (bareTarget.includes('asset') &&
                (id!.toLowerCase().includes('asset') ||
                  bareName.includes('asset')))
            );
          }) ?? null;
        return matchedEntityType?.[1] ?? rawNewTypePhrase;
      };

      const partialRetypeMatch =
        cmd.match(
          /^(?:please\s+)?(?:(?:can|could|would|will|may)\s+you\s+)?(?:please\s+)?(?:(?:retype|reclassify)(?:\s+(?:(?:this|that|selected|current|the)\s+)?(?:node|entity|item)|\s+(?:this|that|selected|current|it))?\s+(?:to|as)|(?:change|set)\s+(?:the\s+)?type(?:\s+of\s+(?:this|that|selected|current|it|(?:(?:this|that|selected|current|the)\s+)?(?:node|entity|item)))?\s+(?:to|as))\s+"?([^".!?？]+)"?/i,
        ) ??
        cmd.match(
          /^(?:(?:请)?(?:能否|可以|能不能|麻烦)?(?:请)?(?:帮我|替我)?)?(?:(?:把|将)?(?:这个|那个|当前|选中)?(?:节点|实体)?\s*)?(?:改类(?:(?:这个|那个|当前|选中)?(?:节点|实体))?\s*(?:为|成)?|修改(?:(?:这个|那个|当前|选中)?(?:节点|实体))?类型\s*(?:为|成)?|归类(?:(?:这个|那个|当前|选中)?(?:节点|实体))?\s*(?:为|成)|设为类型)\s*[「"“]?([^」"”。！？?!\n]+)[」"”]?/,
        );
      if (partialRetypeMatch && hintTargetNodeId) {
        const rawNewTypePhrase = partialRetypeMatch[1]!.trim();
        const resolvedTypeRef = resolveMockEntityType(rawNewTypePhrase);
        return {
          needsClarification: false,
          clarificationQuestion: null,
          operations: [
            {
              operationKind: 'retype_node',
              targetNodeRef: hintTargetNodeId,
              absorbedNodeRefs: null,
              survivorNodeRef: null,
              newName: null,
              newEntityTypeRef: resolvedTypeRef,
              targetEdgeRef: null,
              fromNodeRef: null,
              toNodeRef: null,
              relationTypeRef: null,
              edgeNature: null,
              evidenceNote: null,
              judgmentReason: null,
              sliceIds: null,
              reason: `Researcher reclassified ${hintTargetNodeId} to ${resolvedTypeRef}.`,
            },
          ],
          replyText: `Reclassified "${hintTargetNodeId}" to "${resolvedTypeRef}" and locked override.`,
        };
      }

      const retypeMatch =
        cmd.match(
          /(?:change\s+(?:the\s+)?type\s+of|retype|reclassify)\s+(?:(?:the\s+)?(?:canonical\s+|graph\s+)?(?:node|entity)\s+)?[「"“']?([^"”」'\n]+?)[」"”']?\s+(?:to|as)\s+[「"“']?([^"”」'.!?。！？\n]+)[」"”']?/i,
        ) ??
        cmd.match(
          /(?:把|将)\s*(?:节点|实体)?\s*[「"“]?(.+?)[」"”]?\s*(?:改类|修改类型|归类)(?:为|成)\s*[「"“]?([^」"”。！？?!\n]+)[」"”]?/,
        ) ??
        cmd.match(
          /(?:修改|更改)\s*(?:节点|实体)?\s*[「"“]?(.+?)[」"”]?\s*(?:的)?类型(?:为|成)\s*[「"“]?([^」"”。！？?!\n]+)[」"”]?/,
        );
      if (retypeMatch) {
        const rawNodePhrase = retypeMatch[1]!.trim();
        const rawNewTypePhrase = retypeMatch[2]!.trim();
        const nodeLines = Array.from(
          userText.matchAll(/^-\s+\[([^\]]+)\]\s+"([^"]+)"/gm),
        );
        const matchedNode =
          nodeLines.find(
            (n) =>
              n[2]!.toLowerCase() === rawNodePhrase.toLowerCase() ||
              (/#WO-612/i.test(rawNodePhrase) && /#WO-612/i.test(n[2]!)),
          ) ?? null;
        const resolvedNodeRef =
          matchedNode?.[1] ??
          (/^(?:(?:this|that|selected|current|it)(?:\s+(?:node|entity|item))?|(?:这个|那个|当前|选中)(?:的)?(?:节点|实体)?)$/i.test(
            rawNodePhrase,
          )
            ? hintTargetNodeId
            : rawNodePhrase);
        const resolvedTypeRef = resolveMockEntityType(rawNewTypePhrase);

        if (resolvedNodeRef) {
          return {
            needsClarification: false,
            clarificationQuestion: null,
            operations: [
              {
                operationKind: 'retype_node',
                targetNodeRef: resolvedNodeRef,
                absorbedNodeRefs: null,
                survivorNodeRef: null,
                newName: null,
                newEntityTypeRef: resolvedTypeRef,
                targetEdgeRef: null,
                fromNodeRef: null,
                toNodeRef: null,
                relationTypeRef: null,
                edgeNature: null,
                evidenceNote: null,
                judgmentReason: null,
                sliceIds: null,
                reason: `Researcher reclassified ${resolvedNodeRef} to ${resolvedTypeRef}.`,
              },
            ],
            replyText: `Reclassified "${resolvedNodeRef}" to "${resolvedTypeRef}" and locked override.`,
          };
        }
      }

      const partialMergeMatch =
        cmd.match(
          /^(?:please\s+)?(?:(?:can|could|would|will|may)\s+you\s+)?(?:please\s+)?(?:merge|combine|unify)(?:\s+(?:(?:this|that|selected|current|the)\s+)?(?:node|entity|item)|\s+(?:this|that|selected|current|it))?\s+(?:into|with|to)\s+"?([^".!?？]+)"?/i,
        ) ??
        cmd.match(
          /^(?:(?:请)?(?:能否|可以|能不能|麻烦)?(?:请)?(?:帮我|替我)?)?(?:(?:把|将)(?:这个|那个|当前|选中)?(?:节点|实体)?\s*(?:合并|归并)|(?:合并|归并)\s*(?:这个|那个|当前|选中)?(?:节点|实体)?)\s*(?:到|至|入)\s*(?:节点|实体)?\s*[「"“]?([^」"”。！？?!\n]+)[」"”]?/,
        );
      if (partialMergeMatch && hintTargetNodeId) {
        const survivorPhrase = partialMergeMatch[1]!.trim();
        return {
          needsClarification: false,
          clarificationQuestion: null,
          operations: [
            {
              operationKind: 'merge_node',
              targetNodeRef: hintTargetNodeId,
              absorbedNodeRefs: null,
              survivorNodeRef: survivorPhrase,
              newName: null,
              newEntityTypeRef: null,
              targetEdgeRef: null,
              fromNodeRef: null,
              toNodeRef: null,
              relationTypeRef: null,
              edgeNature: null,
              evidenceNote: null,
              judgmentReason: null,
              sliceIds: null,
              reason: `Researcher merged ${hintTargetNodeId} into ${survivorPhrase}.`,
            },
          ],
          replyText: `Merged "${hintTargetNodeId}" into "${survivorPhrase}" and locked override.`,
        };
      }

      const fullMergeMatch =
        cmd.match(
          /(?:merge|combine|unify)\s+(?:(?:the\s+)?(?:canonical\s+|graph\s+)?(?:nodes?|entities|entity)\s+)?[「"“']?([^"”」'\n]+?)[」"”']?\s+(?:into|with|and)\s+(?:(?:the\s+)?(?:canonical\s+|graph\s+)?(?:node|entity)\s+)?[「"“']?([^"”」'.!?。！？\n]+)[」"”']?/i,
        ) ??
        cmd.match(
          /(?:把|将)\s*(?:节点|实体)?\s*[「"“]?(.+?)[」"”]?\s*(?:合并|归并)(?:到|至|入)\s*(?:节点|实体)?\s*[「"“]?([^」"”。！？?!\n]+)[」"”]?/,
        ) ??
        cmd.match(
          /(?:合并|归并)\s*(?:节点|实体)?\s*[「"“]?(.+?)[」"”]?\s*(?:到|至|入)\s*(?:节点|实体)?\s*[「"“]?([^」"”。！？?!\n]+)[」"”]?/,
        );
      if (fullMergeMatch) {
        const rawAbsorbed = fullMergeMatch[1]!.trim();
        const survivorRef = fullMergeMatch[2]!.trim();
        const absorbedRef =
          /^(?:(?:this|that|selected|current|it)(?:\s+(?:node|entity|item))?|(?:这个|那个|当前|选中)(?:的)?(?:节点|实体)?)$/i.test(
            rawAbsorbed,
          ) && hintTargetNodeId
            ? hintTargetNodeId
            : rawAbsorbed;
        return {
          needsClarification: false,
          clarificationQuestion: null,
          operations: [
            {
              operationKind: 'merge_node',
              targetNodeRef: absorbedRef,
              absorbedNodeRefs: null,
              survivorNodeRef: survivorRef,
              newName: null,
              newEntityTypeRef: null,
              targetEdgeRef: null,
              fromNodeRef: null,
              toNodeRef: null,
              relationTypeRef: null,
              edgeNature: null,
              evidenceNote: null,
              judgmentReason: null,
              sliceIds: null,
              reason: `Researcher merged ${absorbedRef} into ${survivorRef}.`,
            },
          ],
          replyText: `Merged "${absorbedRef}" into "${survivorRef}" and locked override.`,
        };
      }

      const deicticRenameMatch =
        cmd.match(
          /^(?:please\s+)?(?:(?:can|could|would|will|may)\s+you\s+)?(?:please\s+)?(?:rename|relabel)(?:\s+(?:(?:this|that|selected|current|the)\s+)?(?:node|entity|item)|\s+(?:this|that|selected|current|it))?\s+(?:to|as)\s+"?([^".!?？]+)"?/i,
        ) ??
        cmd.match(
          /^(?:(?:请)?(?:能否|可以|能不能|麻烦)?(?:请)?(?:帮我|替我)?)?(?:(?:把|将)?(?:这个|那个|当前|选中)?(?:节点|实体)?\s*)?(?:(?:重命名|改名)(?:(?:这个|那个|当前|选中)?(?:节点|实体))\s*(?:为|成)|(?:重命名|改名)(?:为|成))\s*[「"“]?([^」"”。！？?!\n]+)[」"”]?/,
        );
      if (deicticRenameMatch && hintTargetNodeId) {
        const nextName = deicticRenameMatch[1]!.trim();
        return {
          needsClarification: false,
          clarificationQuestion: null,
          operations: [
            {
              operationKind: 'rename_node',
              targetNodeRef: hintTargetNodeId,
              absorbedNodeRefs: null,
              survivorNodeRef: null,
              newName: nextName,
              newEntityTypeRef: null,
              targetEdgeRef: null,
              fromNodeRef: null,
              toNodeRef: null,
              relationTypeRef: null,
              edgeNature: null,
              evidenceNote: null,
              judgmentReason: null,
              sliceIds: null,
              reason: `Researcher renamed ${hintTargetNodeId} to ${nextName}.`,
            },
          ],
          replyText: `Renamed node "${hintTargetNodeId}" to "${nextName}" and locked override.`,
        };
      }

      const renameMatch =
        cmd.match(
          /(?:rename|relabel)\s+(?:(?:the\s+)?(?:canonical\s+|graph\s+)?(?:node|entity)\s+)?[「"“']?([^"”」'\n]+?)[」"”']?\s+(?:to|as)\s+[「"“']?([^"”」'.!?。！？\n]+)[」"”']?/i,
        ) ??
        cmd.match(
          /(?:(?:把|将)\s*(?:节点|实体)?\s*[「"“]?(.+?)[」"”]?\s*(?:重命名|改名)(?:为|成)|(?:重命名|改名)\s*(?:节点|实体)?\s*[「"“]?(.+?)[」"”]?\s*(?:为|成))\s*[「"“]?([^」"”。！？?!\n]+)[」"”]?/,
        );
      if (renameMatch) {
        const targetNodePhrase = (renameMatch[1] ?? renameMatch[2] ?? '').trim();
        const nextNodeName = (
          renameMatch[3] !== undefined ? renameMatch[3] : renameMatch[2] ?? ''
        ).trim();
        return {
          needsClarification: false,
          clarificationQuestion: null,
          operations: [
            {
              operationKind: 'rename_node',
              targetNodeRef: targetNodePhrase,
              absorbedNodeRefs: null,
              survivorNodeRef: null,
              newName: nextNodeName,
              newEntityTypeRef: null,
              targetEdgeRef: null,
              fromNodeRef: null,
              toNodeRef: null,
              relationTypeRef: null,
              edgeNature: null,
              evidenceNote: null,
              judgmentReason: null,
              sliceIds: null,
              reason: `Researcher renamed ${targetNodePhrase} to ${nextNodeName}.`,
            },
          ],
          replyText: `Renamed node "${targetNodePhrase}" to "${nextNodeName}" and locked override.`,
        };
      }

      const mentionsPureNodeTargetEarly =
        (/\b(?:nodes?|entities|entity)\b|节点|实体/i.test(cmd)) &&
        !(/\b(?:edges?|links?|relations?|triples?|(?:REL|TR)-\d+)\b|连线|关系|虚线|实线|三元组|边/i.test(
          cmd,
        ));

      const enDeicticDeleteNode =
        /^(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:delete|remove|drop)\s+(?:(?:this|that|the\s+selected|selected|the\s+current|current)\s+(?:canonical\s+|graph\s+)?(?:node|entity|item))(?:\s*[.!?？]*$|\b)/i.test(
          cmd,
        ) &&
        (mentionsPureNodeTargetEarly ||
          /^(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:delete|remove|drop)\s+(?:(?:this|that|the\s+selected|selected|the\s+current|current)\s+(?:canonical\s+|graph\s+)?(?:node|entity|item))\s*[.!?？]*$/i.test(
            cmd,
          )) ||
        (/^(?:please\s+)?(?:(?:can|could|would|will|may)\s+you\s+)?(?:please\s+)?(?:delete|remove|drop)\s+(?:this|that|it)\s*[.!?？]*$/i.test(
          cmd,
        ) &&
          Boolean(hintTargetNodeId) &&
          !hintTargetEdgeId);
      const zhDeicticDeleteNode =
        /^(?:(?:请|现在|先)?(?:(?:能否|可以|能不能|麻烦)?(?:请)?(?:帮我|替我)?)?\s*)?(?:(?:删除|删掉|删了|移除|剔除)\s*(?:这个|那个|当前|选中|所选|该|此)(?:的)?(?:节点|实体)|(?:把|将)\s*(?:这个|那个|当前|选中|所选|该|此)(?:的)?(?:节点|实体)\s*(?:删除|删掉|删了|移除|剔除))\s*[.!?。！？]*$/.test(
          cmd,
        ) ||
        (/^(?:(?:请|现在|先)?(?:(?:能否|可以|能不能|麻烦)?(?:请)?(?:帮我|替我)?)?\s*)?(?:(?:删除|删掉|删了|移除|剔除)\s*(?:这个|那个|它)|(?:把|将)\s*(?:这个|那个|它)\s*(?:删除|删掉|删了|移除|剔除))\s*[.!?。！？]*$/.test(
          cmd,
        ) &&
          Boolean(hintTargetNodeId) &&
          !hintTargetEdgeId);
      const explicitDeleteNodeMatch =
        cmd.match(
          /^(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:delete|remove|drop)\s+(?:the\s+)?(?:canonical\s+|graph\s+)?(?:node|entity)\s+[「"“']?([^」"”'.!?？\n]+)[」"”']?\s*[.!?？]*$/i,
        ) ??
        cmd.match(
          /^(?:(?:请)?(?:能否|可以|能不能)?(?:请)?(?:帮我)?)?(?:删除|删掉|移除|剔除)\s*(?:节点|实体)\s*[「"“']?([^」"”'。！？?!\n]+)[」"”']?\s*[.!?。！？]*$/,
        ) ??
        cmd.match(
          /^(?:(?:请)?(?:能否|可以|能不能)?(?:请)?(?:帮我)?)?(?:把|将)\s*(?:节点|实体)\s*[「"“']?([^」"”'。！？?!\n]+?)[」"”']?\s*(?:删除|删掉|移除|剔除)\s*[.!?。！？]*$/,
        ) ??
        cmd.match(
          /^(?:(?:请)?(?:能否|可以|能不能)?(?:请)?(?:帮我)?)?(?:把|将)\s*[「"“']?([^」"”'。！？?!\n]+?)[」"”']?\s*(?:节点|实体)\s*(?:删除|删掉|移除|剔除)\s*[.!?。！？]*$/,
        );

      if (enDeicticDeleteNode || zhDeicticDeleteNode || explicitDeleteNodeMatch) {
        const rawNodeTarget = explicitDeleteNodeMatch?.[1]?.trim() ?? '';
        const isDeicticCaptured =
          !rawNodeTarget ||
          /^(?:this|that|selected|current|the\s+selected|the\s+current|这个|那个|当前|选中|所选)$/i.test(
            rawNodeTarget,
          );
        const resolvedTargetNode = isDeicticCaptured
          ? (hintTargetNodeId ?? (zhDeicticDeleteNode ? '这个节点' : 'this node'))
          : rawNodeTarget;
        return {
          needsClarification: false,
          clarificationQuestion: null,
          operations: [
            {
              operationKind: 'delete_node',
              targetNodeRef: resolvedTargetNode,
              absorbedNodeRefs: null,
              survivorNodeRef: null,
              newName: null,
              newEntityTypeRef: null,
              targetEdgeRef: null,
              fromNodeRef: null,
              toNodeRef: null,
              relationTypeRef: null,
              edgeNature: null,
              evidenceNote: null,
              judgmentReason: null,
              sliceIds: null,
              reason: `Researcher removed node ${resolvedTargetNode}.`,
            },
          ],
          replyText: `Removed node "${resolvedTargetNode}" and recorded an immutable delete_node lock.`,
        };
      }

      const mentionsPureNodeTarget =
        (/\b(?:nodes?|entities|entity)\b|节点|实体/i.test(cmd)) &&
        !(/\b(?:edges?|links?|relations?|triples?|(?:REL|TR)-\d+)\b|连线|关系|虚线|实线|三元组|边/i.test(
          cmd,
        ));

      const enDismissEdgeMatch = !mentionsPureNodeTarget
        ? cmd.match(
            /(?:dismiss|delete|remove|drop|reject)\s+(?:(?:the|an?|this|that|selected|current|weak|tentative|provisional|dashed|solid|observed|confirmed|causal|epistemic|hypothesis|tension|contradiction|lead|edge|link|relation|triple|it)\s+)*((?:REL|TR)-\d+)?/i,
          )
        : null;
      const zhDismissEdgeMatch = !mentionsPureNodeTarget
        ? cmd.match(
            /(?:删除|删掉|删了|移除|剔除|忽略|驳回)\s*(?:(?:这条|这根|这段|那条|那根|那段|当前|选中|所选|的|虚线|实线|牵强的?|因果|假设|张力|矛盾|连线|关系|三元组|边|它)\s*)*((?:REL|TR)-\d+)?/i,
          )
        : null;
      const zhBaDismissEdgeMatch = !mentionsPureNodeTarget
        ? cmd.match(
            /(?:把|将)\s*(?:连线|关系|虚线|实线|假设|张力|三元组|边)?\s*((?:REL|TR)-\d+|(?:这条|这根|这段|那条|那根|那段|当前|选中)[^。！？\n]{0,16}?(?:连线|关系|虚线|实线|假设|张力|边))\s*[^。！？\n]{0,6}?(?:删除|删掉|删了|移除|剔除|忽略|驳回)/i,
          )
        : null;

      const capturedDismissEdgeId =
        enDismissEdgeMatch?.[1] ??
        zhDismissEdgeMatch?.[1] ??
        (zhBaDismissEdgeMatch?.[1] && /^(?:REL|TR)-\d+$/i.test(zhBaDismissEdgeMatch[1].trim())
          ? zhBaDismissEdgeMatch[1].trim()
          : null);

      const hasDismissEdgeIntent = Boolean(
        enDismissEdgeMatch || zhDismissEdgeMatch || zhBaDismissEdgeMatch,
      );
      const resolvedDismissEdgeRef =
        capturedDismissEdgeId ??
        (hasDismissEdgeIntent &&
        (/\b(?:this|that|selected|current|it)\b|这条|这根|这段|那条|那根|那段|这个|那个|当前|选中|它/i.test(cmd)) &&
        hintTargetEdgeId
          ? hintTargetEdgeId
          : hasDismissEdgeIntent &&
              (/\b(?:hypothesis|tension|dashed)\b|假设|张力|因果虚线|虚线/i.test(cmd))
            ? /\bhypothesis\b|假设|因果/i.test(cmd)
              ? 'this hypothesis edge'
              : /\btension\b|张力|矛盾/i.test(cmd)
                ? 'this tension edge'
                : 'this dashed edge'
            : null);

      if (resolvedDismissEdgeRef) {
        return {
          needsClarification: false,
          clarificationQuestion: null,
          operations: [
            {
              operationKind: 'delete_edge',
              targetNodeRef: null,
              absorbedNodeRefs: null,
              survivorNodeRef: null,
              newName: null,
              newEntityTypeRef: null,
              targetEdgeRef: resolvedDismissEdgeRef,
              fromNodeRef: null,
              toNodeRef: null,
              relationTypeRef: null,
              edgeNature: null,
              evidenceNote: null,
              judgmentReason: null,
              sliceIds: null,
              reason: `Researcher dismissed ${resolvedDismissEdgeRef}.`,
            },
          ],
          replyText: `Dismissed ${resolvedDismissEdgeRef} and recorded an immutable delete_edge lock.`,
        };
      }

      const inferMockTargetEdgeNature = ():
        | 'observed'
        | 'tension'
        | 'hypothesis'
        | null => {
        if (
          hintObj?.edgeNature === 'observed' ||
          hintObj?.edgeNature === 'tension' ||
          hintObj?.edgeNature === 'hypothesis'
        ) {
          return hintObj.edgeNature;
        }
        if (
          /\b(?:to|as|into)\s+(?:an?\s+)?(?:epistemic\s+|cross[-\s]source\s+)?tensions?\b|(?:转为|改为|设为|标为|标记为)\s*(?:跨源)?(?:张力|矛盾|冲突)/i.test(
            cmd,
          )
        ) {
          return 'tension';
        }
        if (
          /\b(?:to|as|into)\s+(?:an?\s+)?(?:causal\s+|provisional\s+)?hypothes[ei]s\b|(?:转为|改为|设为|标为|标记为)\s*(?:因果|待考)?假设/i.test(
            cmd,
          )
        ) {
          return 'hypothesis';
        }
        if (
          /\b(?:to|as|into)\s+(?:an?\s+)?(?:confirmed\s+|verified\s+)?(?:observed|fact|solid)\b|(?:转为|改为|设为|升格为|采信为|确认为)\s*(?:已确认)?(?:的)?(?:实线|事实|已确认|已核实|已验证)/i.test(
            cmd,
          )
        ) {
          return 'observed';
        }
        if (
          /\b(?:promote|confirm|verify|solidify)\b|采信|升格|确认为(?!什么|何)|(?:把|将)\s*(?:(?:这条|这根|这段|那条|那根|那段|它)|(?:(?:这条|这根|这段|这个|那条|那根|那段|那个|该|此|当前|选中|所选)(?:的)?\s*)?(?:(?:待考|牵强|因果|跨源|未确认|已确认|虚线|实线|冲突|矛盾|待核|疑似)(?:的)?\s*){0,2}(?:连线|关系|边|三元组|假设|张力|虚线|实线|(?:REL|TR)-\d+))\s*确认(?:\s*一下)?|(?<![已未待])确认(?:\s*一下)?\s*(?:(?:为(?!什么|何)|成)|(?:这条|这根|这段|这个|那条|那根|那段|那个|当前|选中|所选|它)(?=\s*(?:吗)?\s*(?:[，,。！？.!?]|$|[（(]?\s*(?:在|使用|用|结合|基于|通过|引用|根据)))|(?:(?:这条|这根|这段|这个|那条|那根|那段|那个|该|此|当前|选中|所选)(?:的)?\s*)?(?:(?:待考|牵强|因果|跨源|未确认|已确认|虚线|实线|冲突|矛盾|待核|疑似)(?:的)?\s*){0,2}(?:连线|关系|边|三元组|假设|张力|虚线|实线|(?:REL|TR)-\d+))/i.test(
            cmd,
          )
        ) {
          return 'observed';
        }
        if (/\b(?:mark|set|change|update|convert)\b|改为|转为|设为|标为|标记为/i.test(cmd)) {
          if (/\b(?:observed|confirmed|verified|fact|solid)\b|实线|事实|已确认|已核实|已验证/i.test(cmd)) {
            return 'observed';
          }
          if (/\btensions?\b|张力|矛盾|冲突/i.test(cmd)) {
            return 'tension';
          }
          if (/\bhypothes[ei]s\b|假设/i.test(cmd)) {
            return 'hypothesis';
          }
        }
        return null;
      };

      const targetNature = !mentionsPureNodeTarget
        ? inferMockTargetEdgeNature()
        : null;
      const explicitNatureEdgeId =
        cmd.match(/\b((?:REL|TR)-\d+)\b/i)?.[1] ?? null;
      const hasExplicitEdgeNatureVerb =
        /\b(?:promote|confirm|verify|solidify|mark|set|change|update|convert)\b/i.test(
          cmd,
        ) || /(?:采信|升格|(?<![已未待])确认|转为|改为|设为|标为|标记为)/.test(cmd);
      const hasDeicticEdgeNatureCue =
        (/\b(?:promote|confirm|verify|mark|solidify|set|change|update|convert)\b/i.test(
          cmd,
        ) &&
          /\b(?:this|that|selected|current|active|highlighted|focused|target|it)\b|\b(?:the|our)\s+(?:(?:unconfirmed|suggested|dotted|provisional|tentative|causal|epistemic|weak|dashed|amber|solid|observed)\s+){0,2}(?:edge|link|relation|triple|hypothesis|tension|lead)\b/i.test(
            cmd,
          )) ||
        (/(?:采信|升格|确认为(?!什么|何)|(?:把|将)\s*(?:(?:这条|这根|这段|那条|那根|那段|它)|(?:(?:这条|这根|这段|这个|那条|那根|那段|那个|该|此|当前|选中|所选)(?:的)?\s*)?(?:(?:待考|牵强|因果|跨源|未确认|已确认|虚线|实线|冲突|矛盾|待核|疑似)(?:的)?\s*){0,2}(?:连线|关系|边|三元组|假设|张力|虚线|实线|(?:REL|TR)-\d+))\s*确认(?:\s*一下)?|(?<![已未待])确认(?:\s*一下)?\s*(?:(?:为(?!什么|何)|成)|(?:这条|这根|这段|这个|那条|那根|那段|那个|当前|选中|所选|它)(?=\s*(?:吗)?\s*(?:[，,。！？.!?]|$|[（(]?\s*(?:在|使用|用|结合|基于|通过|引用|根据)))|(?:(?:这条|这根|这段|这个|那条|那根|那段|那个|该|此|当前|选中|所选)(?:的)?\s*)?(?:(?:待考|牵强|因果|跨源|未确认|已确认|虚线|实线|冲突|矛盾|待核|疑似)(?:的)?\s*){0,2}(?:连线|关系|边|三元组|假设|张力|虚线|实线))|转为|改为|设为|标为|标记为)/.test(
          cmd,
        ) &&
          /(?:这条|这根|这段|这个|那条|那根|那段|那个|该|此|当前|选中|所选|它|假设|张力|连线|关系|边|三元组|冲突|矛盾|虚线|实线)/.test(
            cmd,
          ));

      const resolvedNatureTargetEdge =
        targetNature && explicitNatureEdgeId && hasExplicitEdgeNatureVerb
          ? explicitNatureEdgeId
          : targetNature && hasDeicticEdgeNatureCue
            ? (hintTargetEdgeId ??
              (/\bhypothesis\b|假设|因果/i.test(cmd)
                ? '这条假设连线'
                : /\btension\b|张力|矛盾|冲突/i.test(cmd)
                  ? '这条张力连线'
                  : '这条边'))
            : null;

      if (targetNature && resolvedNatureTargetEdge) {
        return {
          needsClarification: false,
          clarificationQuestion: null,
          operations: [
            {
              operationKind: 'set_edge_nature',
              targetNodeRef: null,
              absorbedNodeRefs: null,
              survivorNodeRef: null,
              newName: null,
              newEntityTypeRef: null,
              targetEdgeRef: resolvedNatureTargetEdge,
              fromNodeRef: null,
              toNodeRef: null,
              relationTypeRef: null,
              edgeNature: targetNature,
              evidenceNote: null,
              judgmentReason:
                targetNature === 'observed'
                  ? 'Confirmed by researcher field inspection.'
                  : `Updated relation epistemic nature to ${targetNature}.`,
              sliceIds: null,
              reason: `Updated ${resolvedNatureTargetEdge} nature to ${targetNature}.`,
            },
          ],
          replyText:
            targetNature === 'observed'
              ? `Promoted ${resolvedNatureTargetEdge} to confirmed observed relation.`
              : `Updated ${resolvedNatureTargetEdge} nature to ${targetNature}.`,
        };
      }

      const addEdgeMatch = cmd.match(
        /(?:add|create|build|connect)\s+(?:an?\s+)?(?:observed\s+|tension\s+|hypothesis\s+)?(?:edge|link|relation|triple)\s+between\s+(.+?)\s+and\s+([^.!?？]+)/i,
      );
      const linkConnectMatch = !addEdgeMatch
        ? cmd.match(
            /^(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:link|connect)\s+"?(.+?)"?\s+(?:to|with)\s+"?([^".!?？]+)"?/i,
          )
        : null;
      if (addEdgeMatch || linkConnectMatch) {
        const rawEndpointA = (
          addEdgeMatch?.[1] ??
          linkConnectMatch?.[1] ??
          ''
        ).trim();
        const rawEndpointB = (
          addEdgeMatch?.[2] ??
          linkConnectMatch?.[2] ??
          ''
        ).trim();

        const nodeLines = Array.from(
          userText.matchAll(/^-\s+\[([^\]]+)\]\s+"([^"]+)"\s+\(type=([^,)]+)/gm),
        );
        const relTypesLine =
          userText.match(/^Shared Relation Types:\s*(.+)$/m)?.[1] ?? '';
        const sharedRelPairs = Array.from(
          relTypesLine.matchAll(
            /([A-Za-z0-9_-]+):"([^"]+)"\s+\(([^)->]+)->([^)]+)\)/g,
          ),
        );

        if (linkConnectMatch) {
          const fromNodeId =
            /^(?:this|that|selected|current|it)(?:\s+(?:node|entity|item))?$/i.test(
              rawEndpointA,
            ) && hintTargetNodeId
              ? hintTargetNodeId
              : rawEndpointA;
          const fromMeta = nodeLines.find((n) => n[1] === fromNodeId);
          const toMeta = nodeLines.find(
            (n) =>
              n[1]?.toLowerCase() === rawEndpointB.toLowerCase() ||
              n[2]?.toLowerCase() === rawEndpointB.toLowerCase() ||
              n[2]?.toLowerCase().includes(rawEndpointB.toLowerCase()),
          );
          const matchedRel =
            sharedRelPairs.find(
              (r) =>
                (!fromMeta || r[3] === fromMeta[3]) &&
                (!toMeta || r[4] === toMeta[3]),
            ) ?? sharedRelPairs[0];

          return {
            needsClarification: false,
            clarificationQuestion: null,
            operations: [
              {
                operationKind: 'add_edge',
                targetNodeRef: null,
                absorbedNodeRefs: null,
                survivorNodeRef: null,
                newName: null,
                newEntityTypeRef: null,
                targetEdgeRef: null,
                fromNodeRef: fromNodeId,
                toNodeRef: toMeta?.[1] ?? rawEndpointB,
                relationTypeRef: matchedRel?.[1] ?? 'RT-POWERS',
                edgeNature: 'observed',
                evidenceNote: 'Added via researcher natural-language governance.',
                judgmentReason: null,
                sliceIds: ['SLC-01'],
                reason: `Linked ${fromNodeId} to ${rawEndpointB}.`,
              },
            ],
            replyText: `Linked "${fromNodeId}" to "${rawEndpointB}".`,
          };
        }

        const relLines = Array.from(
          userText.matchAll(
            /^-\s+\[([^\]]+)\]\s+([^\s(]+)\s+\("([^"]+)"\):\s+([^\s]+)\s+->\s+([^\s[]+)/gm,
          ),
        );
        const relId = relLines[0]?.[1] ?? sharedRelPairs[0]?.[1] ?? 'RT-DOCUMENTS';
        const expectedFromType = relLines[0]?.[4] ?? sharedRelPairs[0]?.[3];
        const expectedToType = relLines[0]?.[5] ?? sharedRelPairs[0]?.[4];
        const fromNode =
          nodeLines.find((n) => n[3] === expectedFromType) ?? nodeLines[0];
        const toNode =
          nodeLines.find(
            (n) => n[3] === expectedToType && n[1] !== fromNode?.[1],
          ) ?? nodeLines[1];
        return {
          needsClarification: false,
          clarificationQuestion: null,
          operations: [
            {
              operationKind: 'add_edge',
              targetNodeRef: null,
              absorbedNodeRefs: null,
              survivorNodeRef: null,
              newName: null,
              newEntityTypeRef: null,
              targetEdgeRef: null,
              fromNodeRef: fromNode?.[1] ?? rawEndpointA,
              toNodeRef: toNode?.[1] ?? rawEndpointB,
              relationTypeRef: relId,
              edgeNature: 'observed',
              evidenceNote: 'Added via researcher natural-language governance.',
              judgmentReason: null,
              sliceIds: ['SLC-01'],
              reason: `Connected ${rawEndpointA} and ${rawEndpointB}.`,
            },
          ],
          replyText: `Created observed edge between "${rawEndpointA}" and "${rawEndpointB}".`,
        };
      }

      return {
        needsClarification: true,
        clarificationQuestion: 'Please specify the target node or edge to govern.',
        operations: [],
        replyText: 'Please specify the target node or edge to govern.',
      };
    }

    case 'deliverable_synthesis': {
      const synthSeq = (state.deliverableSynthesisCalls =
        (state.deliverableSynthesisCalls ?? 0) + 1);
      const nodeSection =
        userText.split('[SOLID OBSERVED FACTS]')[0] ?? userText;
      const nodeIds = parseBracketIdsWithPrefix(nodeSection, /^-\s+\[([^\]]+)\]\s+"/gm);
      const edgeIds = parseBracketIdsWithPrefix(userText, /^-\s+\[(REL-[^\]]+|TR-[^\]]+)\]/gm);
      const validNodes = nodeIds.slice(0, 6);
      const validEdges = edgeIds.slice(0, 4);

      const primaryNodes = validNodes.slice(0, 2);
      const primaryEdges = validEdges.slice(0, 2);
      const secondaryNodes =
        validNodes.slice(1, 3).length > 0 ? validNodes.slice(1, 3) : primaryNodes.slice(0, 1);
      const secondaryEdges =
        validEdges.slice(1, 3).length > 0 ? validEdges.slice(1, 3) : primaryEdges.slice(0, 1);

      const citedNodes = state.injectHallucinatedCitations
        ? [...primaryNodes, 'node-hallucinated-999']
        : primaryNodes;
      const citedEdges = state.injectHallucinatedCitations
        ? [...primaryEdges, 'REL-HALLUCINATED-999']
        : primaryEdges;

      return {
        title: `East Alley Nighttime Lighting Grounded Synthesis (${synthSeq})`,
        sections: [
          {
            heading: '1. Observed Infrastructure & Mobility Baseline',
            takeaway: 'Confirmed field measurements link Relay R-04 circuit behavior to Lamp #07.',
            body: 'Empirical observations establish the baseline circuit and nighttime pedestrian corridor conditions.',
            citedNodeIds: citedNodes,
            citedEdgeIds: citedEdges,
          },
          {
            heading: '2. Cross-Source Tensions & Provisional Hypotheses',
            takeaway: 'Discrepancies remain between ticket closure logs and measured evening lux levels.',
            body: 'Cross-source discrepancies and provisional causal hypotheses highlight unresolved relay contact oxidation.',
            citedNodeIds: secondaryNodes,
            citedEdgeIds: secondaryEdges,
          },
          {
            heading: '3. Field Verification Plan & Operational Controls',
            takeaway: `Structured follow-up verification criteria scheduled for synthesis revision ${synthSeq}.`,
            body: `Nighttime voltage load verification and corridor lux logging close open relay inspection leads (revision ${synthSeq}).`,
            citedNodeIds: validNodes.slice(0, 3),
            citedEdgeIds: validEdges.slice(0, 2),
          },
        ],
        evidenceGaps: [
          {
            label: 'Post-Maintenance Lux Check',
            detail: 'Verify corridor lux levels after terminal replacement.',
            actionType: 'open_add_source',
            payload: 'modal',
          },
        ],
        replyText:
          `Synthesized revision ${synthSeq} grounded deliverable with verified knowledge graph citations.`,
      };
    }

    case 'artifact_section_rewrite': {
      const idxMatch = userText.match(/TARGET SECTION INDEX\(ES\) TO REWRITE \(0-based\):\s*\[(\d+)/);
      const targetIdx = idxMatch ? Number.parseInt(idxMatch[1]!, 10) : 0;
      const nodeSection = userText.split('[SOLID OBSERVED FACTS]')[0] ?? userText;
      const nodeIds = parseBracketIdsWithPrefix(nodeSection, /^-\s+\[([^\]]+)\]\s+"/gm);
      const edgeIds = parseBracketIdsWithPrefix(userText, /^-\s+\[(REL-[^\]]+|TR-[^\]]+)\]/gm);

      const citedNodes = state.injectHallucinatedCitations
        ? [...nodeIds.slice(0, 2), 'node-hallucinated-999']
        : nodeIds.slice(0, 2);
      const citedEdges = state.injectHallucinatedCitations
        ? [...edgeIds.slice(0, 2), 'REL-HALLUCINATED-999']
        : edgeIds.slice(0, 2);

      return {
        updatedTitle: null,
        rewrittenSections: [
          {
            sectionIndex: targetIdx,
            heading: '1. Rewritten Grounded Infrastructure Analysis (v2)',
            takeaway: 'Refined section highlighting verified hardware measurements and contactor transients.',
            body: 'Updated prose incorporating researcher refinement instructions while preserving strict KG provenance.',
            citedNodeIds: citedNodes,
            citedEdgeIds: citedEdges,
          },
        ],
        evidenceGaps: null,
        replyText: 'Rewrote targeted deliverable section into version v2.',
      };
    }

    case 'co_investigator_discussion':
      return {
        replyText:
          'Grounded Co-Investigator research plan and methodological discussion based on your active sources and slices.',
      };

    default:
      return { ok: true };
  }
}

export async function startMockOpenAiServer(): Promise<MockOpenAiServerHandle> {
  const state: MockOpenAiControlState = {
    delayMs: 0,
    injectHallucinatedCitations: false,
    chatCallCount: 0,
    embedCallCount: 0,
    lastSchemaNames: [],
  };

  const server = http.createServer(async (req, res) => {
    const url = req.url?.split('?')[0] ?? '/';

    if (req.method === 'GET' && url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'mock-gpt-4o', object: 'model' },
            { id: 'mock-text-embedding-3-small', object: 'model' },
          ],
        }),
      );
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

    if (state.delayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, state.delayMs));
    }

    if (req.method === 'POST' && url === '/v1/embeddings') {
      state.embedCallCount += 1;
      const rawInput = parsedBody.input;
      const inputs = Array.isArray(rawInput)
        ? rawInput.map((v) => String(v))
        : [String(rawInput ?? '')];

      const data = inputs.map((text, index) => ({
        object: 'embedding',
        index,
        embedding: computeDeterministicTextEmbedding768(text),
      }));

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data,
          model: String(parsedBody.model ?? 'mock-text-embedding-3-small'),
        }),
      );
      return;
    }

    if (req.method === 'POST' && url === '/v1/chat/completions') {
      state.chatCallCount += 1;
      const responseFormat = parsedBody.response_format as
        | { type?: string; json_schema?: { name?: string } }
        | undefined;
      const schemaName = responseFormat?.json_schema?.name ?? 'unknown';
      state.lastSchemaNames.push(schemaName);

      const userText = extractUserMessageText(parsedBody.messages);
      const structured = buildMockStructuredPayload(schemaName, userText, state);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `chatcmpl-mock-${state.chatCallCount}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: String(parsedBody.model ?? 'mock-gpt-4o'),
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: JSON.stringify(structured),
              },
              finish_reason: 'stop',
            },
          ],
        }),
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Unknown mock route ${url}` } }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    state,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      }),
  };
}

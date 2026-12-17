import crypto from 'node:crypto';
import { inArray, sql } from 'drizzle-orm';
import { case04StoredId } from '../../src/domain/case04Ids';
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
  ONTOLOGY_LENSES,
  STAGED_PRESET_SOURCES,
  type DataSlice,
  type EntityMention,
  type ProjectSource,
  type RelationTriple,
  type SourceAnchorKind,
} from '../../src/domain/data';
import type { AnchorBBoxJson, AnchorStructuredPayloadJson } from '../../src/domain/apiTypes';
import { createInitialStudioState, formatArtifactAsMarkdown } from '../../src/domain/workspace';
import { EMBEDDING_DIMENSIONS, normalizeEmbeddingTo768 } from '../skills/types';
import type { AppDatabase } from './client';
import * as schema from './schema';
import {
  invalidateActiveProjectIdCache,
  lockProjectLifecycle,
} from './workspaceHydrator';

export { CASE_04_PROJECT_ID };
export const DETERMINISTIC_EMBEDDING_SPACE_ID = 'deterministic-hash-768';

/**
 * Deterministic signed feature-hashing 768-d embedding generator for offline seed data.
 * Projects word unigrams, word bigrams, and character 3-grams into R^768 and L2-normalizes
 * so pgvector HNSW cosine similarity queries return semantically coherent rankings on Case #04.
 */
export function computeDeterministicTextEmbedding768(text: string): number[] {
  const raw = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const cleaned = (text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    return raw;
  }

  const words = cleaned.split(/[^a-z0-9#\u4e00-\u9fff]+/).filter(Boolean);
  const features: Array<{ token: string; weight: number }> = [];

  for (let i = 0; i < words.length; i++) {
    features.push({ token: `w:${words[i]}`, weight: 2.0 });
    if (i + 1 < words.length) {
      features.push({ token: `bg:${words[i]}_${words[i + 1]}`, weight: 1.5 });
    }
  }

  const compact = cleaned.slice(0, 240);
  for (let i = 0; i <= compact.length - 3; i++) {
    features.push({ token: `c3:${compact.slice(i, i + 3)}`, weight: 0.4 });
  }

  for (const feat of features) {
    const digest = crypto.createHash('sha256').update(feat.token).digest();
    const bucketA = digest.readUInt16BE(0) % EMBEDDING_DIMENSIONS;
    const signA = (digest[2] & 1) === 0 ? 1 : -1;
    const bucketB = digest.readUInt16BE(4) % EMBEDDING_DIMENSIONS;
    const signB = (digest[6] & 1) === 0 ? 1 : -1;
    raw[bucketA] += signA * feat.weight;
    raw[bucketB] += signB * (feat.weight * 0.5);
  }

  return normalizeEmbeddingTo768(raw);
}

function inferSeedMimeType(filename: string, modality: ProjectSource['modality']): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.txt')) return 'text/plain; charset=utf-8';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (modality === 'audio') return 'audio/mpeg';
  if (modality === 'image') return 'image/jpeg';
  if (modality === 'video') return 'video/mp4';
  return 'application/pdf';
}

interface AnchorSeedRow {
  id: string;
  projectId: string;
  sourceId: string;
  anchorKind: SourceAnchorKind;
  pageNo: number | null;
  locator: string;
  startSec: number | null;
  endSec: number | null;
  bboxJson: AnchorBBoxJson | null;
  speaker: string | null;
  rawText: string;
  structuredPayloadJson: AnchorStructuredPayloadJson | null;
  sortOrder: number;
  createdAt: Date;
}

function buildAnchorsForSource(
  projectId: string,
  src: ProjectSource,
  baseTimestampMs: number,
): AnchorSeedRow[] {
  const rows: AnchorSeedRow[] = [];
  let sortOrder = 0;

  if (src.keyframes && src.keyframes.length > 0) {
    for (const kf of src.keyframes) {
      rows.push({
        id: kf.id,
        projectId,
        sourceId: src.id,
        anchorKind: 'video_keyframe',
        pageNo: null,
        locator: kf.locator,
        startSec: kf.timestampSec,
        endSec: null,
        bboxJson: null,
        speaker: null,
        rawText: kf.caption,
        structuredPayloadJson: { scene: kf.scene },
        sortOrder: sortOrder++,
        createdAt: new Date(baseTimestampMs + sortOrder),
      });
    }
  }

  if (src.regions && src.regions.length > 0) {
    for (const reg of src.regions) {
      rows.push({
        id: reg.id,
        projectId,
        sourceId: src.id,
        anchorKind: 'image_region',
        pageNo: null,
        locator: reg.label,
        startSec: null,
        endSec: null,
        bboxJson: { x: reg.x, y: reg.y, w: reg.w, h: reg.h },
        speaker: null,
        rawText: reg.caption,
        structuredPayloadJson: null,
        sortOrder: sortOrder++,
        createdAt: new Date(baseTimestampMs + sortOrder),
      });
    }
  }

  if (src.segments && src.segments.length > 0) {
    for (const seg of src.segments) {
      const pageMatch = /^(?:Page\s+|第\s*)(\d+)/i.exec(seg.locator);
      const pageNo = pageMatch ? Number(pageMatch[1]) : null;
      let anchorKind: SourceAnchorKind = 'paragraph';
      let structuredPayloadJson: AnchorStructuredPayloadJson | null = null;

      if (/Footnote|脚注/i.test(seg.locator)) {
        anchorKind = 'footnote';
      } else if (/Table\s*\d+|表\s*\d+/i.test(seg.locator)) {
        anchorKind = 'table';
      } else if (seg.speaker && src.modality === 'document') {
        anchorKind = 'speaker_turn';
      } else if (src.modality === 'audio') {
        if (/clicking|咔嗒/i.test(seg.text)) {
          anchorKind = 'audio_event';
          structuredPayloadJson = { acousticEvent: '0.1 Hz 继电器未吸合咔嗒声' };
        } else {
          anchorKind = 'audio_segment';
        }
      } else if (src.modality === 'video') {
        anchorKind = 'audio_segment';
      }

      rows.push({
        id: seg.id,
        projectId,
        sourceId: src.id,
        anchorKind,
        pageNo,
        locator: seg.locator,
        startSec: seg.startTimeSec ?? null,
        endSec: seg.endTimeSec ?? null,
        bboxJson: null,
        speaker: seg.speaker ?? null,
        rawText: seg.text,
        structuredPayloadJson,
        sortOrder: sortOrder++,
        createdAt: new Date(baseTimestampMs + sortOrder),
      });
    }
  }

  return rows;
}

async function allocateCase04Ids(tx: AppDatabase): Promise<(id: string) => string> {
  const sourceIds = [
    ...INITIAL_SOURCES.map((source) => source.id),
    ...STAGED_PRESET_SOURCES.map((preset) => preset.source.id),
  ];
  const sliceIds = [
    ...INITIAL_SLICES.map((slice) => slice.id),
    ...STAGED_PRESET_SOURCES.flatMap((preset) => preset.slices.map((slice) => slice.id)),
  ];

  // Serialize with the slicer's final allocation. Never rename existing uploads or
  // let one collision leave a mixture of template and namespaced sample IDs.
  await tx.execute(
    sql`LOCK TABLE sources, source_anchors, data_slices, project_themes IN SHARE ROW EXCLUSIVE MODE`,
  );
  for (let namespace = 0; ; namespace++) {
    const storedId = (id: string) => case04StoredId(id, namespace);
    const [source] = await tx
      .select({ id: schema.sources.id })
      .from(schema.sources)
      .where(inArray(schema.sources.id, sourceIds.map(storedId)))
      .limit(1);
    if (source) continue;
    const [slice] = await tx
      .select({ id: schema.dataSlices.id })
      .from(schema.dataSlices)
      .where(inArray(schema.dataSlices.id, sliceIds.map(storedId)))
      .limit(1);
    if (!slice) return storedId;
  }
}

/** Load the sample once, preserving previously imported or edited projects. */
export async function seedCase04(
  db: AppDatabase,
  opts: { makeActive?: boolean; onlyIfEmpty?: boolean } = {},
): Promise<{ seeded: boolean; projectId: string }> {
  invalidateActiveProjectIdCache(db);
  const result = await db.transaction(async (tx) => {
    await lockProjectLifecycle(tx);
    const projects = await tx
      .select({ id: schema.projects.id, isActive: schema.projects.isActive })
      .from(schema.projects);
    const existingActive = projects.find((p) => p.isActive);
    if (opts.onlyIfEmpty && projects.length) {
      return { seeded: false, projectId: (existingActive ?? projects[0]!).id };
    }
    if (projects.some((p) => p.id === CASE_04_PROJECT_ID)) {
      return { seeded: false, projectId: CASE_04_PROJECT_ID };
    }

    const storedId = await allocateCase04Ids(tx);
    const shouldActivate = opts.makeActive ?? !existingActive;
    const refState = createInitialStudioState();
    const refArtifact = refState.generatedArtifact!;
    const refMarkdown = formatArtifactAsMarkdown(refState, refArtifact)
      .replace(/\b(?:SRC|SLC)-\d+\b/g, storedId);
    const baseEpoch = Date.UTC(2026, 5, 20, 22, 50, 0, 0);

    if (shouldActivate && existingActive) {
      await tx.update(schema.projects).set({ isActive: false });
    }

    // 1. Project row
    await tx.insert(schema.projects).values({
      id: CASE_04_PROJECT_ID,
      title: CASE_DOSSIER_TITLE,
      description:
        'FieldNotes · 案例 #04：东巷夜间行人绕行、#07 号路灯持续熄灭与 R-04 壁挂继电箱故障审计。',
      caseDossierTitle: CASE_DOSSIER_TITLE,
      isCase04Seed: true,
      isActive: shouldActivate,
      activeStage: 'sources',
      activeLensId: 'balanced',
      ontologyColdStart: false,
      schemaVersion: 1,
      embeddingModelId: DETERMINISTIC_EMBEDDING_SPACE_ID,
      uiStateJson: {
        sourcesSubPage: 'curation',
        highlightedSliceId: null,
        sourceFilterId: null,
        curateModalityFilter: null,
        curateSignalFilterId: null,
        activeSliceTheme: 'all',
        activeThemeSlug: 'all',
        sourcesSidebarCollapsed: false,
        selectedGraphItemId: 'REL-05',
        graphCanvasFilter: null,
        includeSuggestedInGraph: true,
        activeArtifactKind: 'framework',
        customSynthesisPrompt: '',
        dismissedNudgeIds: [],
        agentDrawerOpen: false,
        addSourceModalOpen: false,
        notice: '',
        seq: 100,
      },
      createdAt: new Date(baseEpoch),
      updatedAt: new Date(baseEpoch),
    });

    // 2. Sources (5 active + 2 staged presets) & 3. Source Anchors (14 active + 3 staged)
    const allSourcesToInsert: Array<{
      src: ProjectSource;
      isStagedPreset: boolean;
      presetId: string | null;
      sortOrder: number;
    }> = [
      ...INITIAL_SOURCES.map((src, idx) => ({
        src,
        isStagedPreset: false,
        presetId: null,
        sortOrder: idx,
      })),
      ...STAGED_PRESET_SOURCES.map((preset, idx) => ({
        src: preset.source,
        isStagedPreset: true,
        presetId: preset.presetId,
        sortOrder: INITIAL_SOURCES.length + idx,
      })),
    ];

    const anchorRows: AnchorSeedRow[] = [];
    await tx.insert(schema.sources).values(
      allSourcesToInsert.map(({ src, isStagedPreset, presetId, sortOrder }) => {
        const ts = baseEpoch + sortOrder * 100;
        const id = storedId(src.id);
        anchorRows.push(...buildAnchorsForSource(CASE_04_PROJECT_ID, { ...src, id }, ts));
        return {
          id,
          projectId: CASE_04_PROJECT_ID,
          title: src.title,
          filename: src.filename,
          modality: src.modality,
          mimeType: inferSeedMimeType(src.filename, src.modality),
          blobKey: null,
          hasBlob: false,
          sizeBytes: null,
          mediaUrl: null,
          imageUrl: src.imageUrl ?? null,
          included: src.included,
          isStagedPreset,
          presetId,
          meta: src.meta,
          summary: src.summary,
          dateRecorded: src.dateRecorded,
          durationSec: src.durationSec ?? null,
          waveformJson: src.waveform ? [...src.waveform] : null,
          ingestStatus: 'ready' as const,
          ingestError: null,
          sortOrder,
          createdAt: new Date(ts),
          updatedAt: new Date(ts),
        };
      }),
    );

    await tx.insert(schema.sourceAnchors).values(anchorRows);

    // 4. Project Themes (3 rows)
    await tx.insert(schema.projectThemes).values(
      CASE_04_THEMES.map((theme, idx) => ({
        id: theme.id,
        projectId: CASE_04_PROJECT_ID,
        slug: theme.slug,
        label: theme.label,
        takeaway: theme.takeaway,
        description: theme.description,
        origin: theme.origin,
        sortOrder: idx,
        createdAt: new Date(baseEpoch + idx),
        updatedAt: new Date(baseEpoch + idx),
      })),
    );

    // 5. Data Slices (11 active + 3 staged = 14 rows with 768-d embeddings)
    const allSlicesToInsert: Array<{
      slice: DataSlice;
      isStagedPreset: boolean;
      presetId: string | null;
      sortOrder: number;
    }> = [
      ...INITIAL_SLICES.map((slice, idx) => ({
        slice,
        isStagedPreset: false,
        presetId: null,
        sortOrder: idx,
      })),
      ...STAGED_PRESET_SOURCES.flatMap((preset) =>
        preset.slices.map((slice) => ({
          slice,
          isStagedPreset: true,
          presetId: preset.presetId,
          sortOrder: 0,
        })),
      ).map((entry, idx) => ({
        ...entry,
        sortOrder: INITIAL_SLICES.length + idx,
      })),
    ];

    await tx.insert(schema.dataSlices).values(
      allSlicesToInsert.map(({ slice, isStagedPreset, presetId, sortOrder }) => {
        const embedInput = [
          slice.headline,
          slice.summary,
          slice.rawQuote ?? '',
          slice.signals.join(' '),
          slice.themes.join(' '),
          slice.boundary,
        ]
          .filter(Boolean)
          .join(' — ');
        const ts = baseEpoch + 1000 + sortOrder;
        return {
          id: storedId(slice.id),
          projectId: CASE_04_PROJECT_ID,
          sourceId: storedId(slice.sourceId),
          anchorId: slice.anchorId,
          method: slice.method,
          locator: slice.locator,
          headline: slice.headline,
          summary: slice.summary,
          fieldsJson: slice.fields.map((f) => ({ label: f.label, value: f.value })),
          signals: [...slice.signals],
          themeIds: [...slice.themes],
          epistemicBoundary: slice.boundary,
          rawQuote: slice.rawQuote ?? null,
          highlightSpan: slice.highlightSpan ?? null,
          audioRangeJson: slice.audioRangeSec ? ([...slice.audioRangeSec] as [number, number]) : null,
          videoRangeJson: slice.videoRangeSec ? ([...slice.videoRangeSec] as [number, number]) : null,
          regionId: slice.regionId ?? null,
          keyframeId: slice.keyframeId ?? null,
          focused: slice.focused,
          isStagedPreset,
          presetId,
          embedding: computeDeterministicTextEmbedding768(embedInput),
          embeddingSpaceId: DETERMINISTIC_EMBEDDING_SPACE_ID,
          sortOrder,
          createdAt: new Date(ts),
          updatedAt: new Date(ts),
        };
      }),
    );

    // 6. Shared Ontology Pool (5 entity types + 6 relation types from balanced schema)
    const baseEntityTypes = ONTOLOGY_LENSES.balanced.entityTypes;
    const baseRelationTypes = ONTOLOGY_LENSES.balanced.relationTypes;
    const baseEntityMap = new Map(baseEntityTypes.map((et) => [et.id, et]));
    const baseRelationMap = new Map(baseRelationTypes.map((rt) => [rt.id, rt]));

    await tx.insert(schema.ontologyEntityTypes).values(
      baseEntityTypes.map((et, idx) => ({
        id: et.id,
        projectId: CASE_04_PROJECT_ID,
        name: et.name,
        color: et.color,
        description: et.description,
        examples: et.examples,
        origin: et.origin,
        sortOrder: idx,
        createdAt: new Date(baseEpoch + idx),
        updatedAt: new Date(baseEpoch + idx),
      })),
    );

    await tx.insert(schema.ontologyRelationTypes).values(
      baseRelationTypes.map((rt, idx) => ({
        id: rt.id,
        projectId: CASE_04_PROJECT_ID,
        name: rt.name,
        label: rt.label,
        fromTypeId: rt.fromTypeId,
        toTypeId: rt.toTypeId,
        description: rt.description,
        isSymmetric: Boolean(rt.isSymmetric),
        origin: rt.origin,
        sortOrder: idx,
        createdAt: new Date(baseEpoch + idx),
        updatedAt: new Date(baseEpoch + idx),
      })),
    );

    // 7. Ontology Lenses (3 rows) & Lens Type Memberships (25 rows = 11 + 7 + 7)
    const lensRows = CASE_04_LENSES.map((lens, idx) => ({
      id: `case04-lens-${lens.slug ?? lens.id}`,
      projectId: CASE_04_PROJECT_ID,
      slug: lens.slug ?? lens.id,
      name: lens.name,
      shortLabel: lens.shortLabel,
      tagline: lens.tagline,
      description: lens.description,
      origin: 'seed' as const,
      sortOrder: idx,
      createdAt: new Date(baseEpoch + idx),
      updatedAt: new Date(baseEpoch + idx),
    }));
    await tx.insert(schema.ontologyLenses).values(lensRows);

    const membershipRows: Array<typeof schema.lensTypeMemberships.$inferInsert> = [];
    for (const lens of CASE_04_LENSES) {
      const slug = lens.slug ?? lens.id;
      const dbLensId = `case04-lens-${slug}`;

      lens.entityTypes.forEach((et, idx) => {
        const base = baseEntityMap.get(et.id)!;
        membershipRows.push({
          id: `ltm-${slug}-ent-${et.id}`,
          projectId: CASE_04_PROJECT_ID,
          lensId: dbLensId,
          memberKind: 'entity',
          entityTypeId: et.id,
          relationTypeId: null,
          overrideName: et.name !== base.name ? et.name : null,
          overrideLabel: null,
          overrideDescription: et.description !== base.description ? et.description : null,
          overrideExamples: et.examples !== base.examples ? et.examples : null,
          sortOrder: idx,
        });
      });

      lens.relationTypes.forEach((rt, idx) => {
        const base = baseRelationMap.get(rt.id)!;
        membershipRows.push({
          id: `ltm-${slug}-rel-${rt.id}`,
          projectId: CASE_04_PROJECT_ID,
          lensId: dbLensId,
          memberKind: 'relation',
          entityTypeId: null,
          relationTypeId: rt.id,
          overrideName: rt.name !== base.name ? rt.name : null,
          overrideLabel: rt.label !== base.label ? rt.label : null,
          overrideDescription: rt.description !== base.description ? rt.description : null,
          overrideExamples: null,
          sortOrder: idx,
        });
      });
    }
    await tx.insert(schema.lensTypeMemberships).values(membershipRows);

    // 8. Canonical Nodes (7 rows with exact FIXED_COORDS & 768-d embeddings)
    await tx.insert(schema.canonicalNodes).values(
      CASE_04_INITIAL_NODES.map((node, idx) => ({
        id: node.id,
        projectId: CASE_04_PROJECT_ID,
        canonicalName: node.canonicalName,
        aliases: node.aliases ? [...node.aliases] : [],
        primaryTypeId: node.primaryTypeId,
        description: node.description ?? '',
        layoutX: node.layoutX,
        layoutY: node.layoutY,
        mergedIntoId: null,
        embedding: computeDeterministicTextEmbedding768(
          `${node.canonicalName} ${(node.aliases ?? []).join(' ')} ${node.description ?? ''}`,
        ),
        embeddingSpaceId: DETERMINISTIC_EMBEDDING_SPACE_ID,
        createdAt: new Date(baseEpoch + 2000 + idx),
        updatedAt: new Date(baseEpoch + 2000 + idx),
      })),
    );

    // 9. Entity Mentions (14 active + 3 staged = 17 rows)
    const allMentionsToInsert: Array<{
      mention: EntityMention;
      isStagedPreset: boolean;
      presetId: string | null;
      idx: number;
    }> = [
      ...INITIAL_MENTIONS.map((mention, idx) => ({
        mention,
        isStagedPreset: false,
        presetId: null,
        idx,
      })),
      ...STAGED_PRESET_SOURCES.flatMap((preset) =>
        preset.mentions.map((mention) => ({
          mention,
          isStagedPreset: true,
          presetId: preset.presetId,
          idx: 0,
        })),
      ).map((entry, idx) => ({
        ...entry,
        idx: INITIAL_MENTIONS.length + idx,
      })),
    ];

    await tx.insert(schema.entityMentions).values(
      allMentionsToInsert.map(({ mention, isStagedPreset, presetId, idx }) => ({
        id: mention.id,
        projectId: CASE_04_PROJECT_ID,
        canonicalNodeId: mention.canonicalNodeId,
        canonicalName: mention.canonicalName,
        entityTypeId: mention.entityTypeId,
        sourceId: storedId(mention.sourceId),
        sliceId: mention.sliceId ? storedId(mention.sliceId) : null,
        anchorId: mention.anchorId ?? mention.segmentId ?? mention.regionId ?? null,
        segmentId: mention.segmentId ?? null,
        regionId: mention.regionId ?? null,
        locator: mention.locator,
        excerpt: mention.excerpt,
        confidence: mention.confidence,
        rationale: mention.rationale,
        status: mention.status,
        isStagedPreset,
        presetId,
        createdAt: new Date(baseEpoch + 3000 + idx),
        updatedAt: new Date(baseEpoch + 3000 + idx),
      })),
    );

    // 10. Relation Triples (6 active + 2 staged = 8 rows) & Triple Slices (14 active + 4 staged = 18 rows)
    const sliceSourceMap = new Map<string, string>(
      allSlicesToInsert.map(({ slice }) => [slice.id, slice.sourceId]),
    );

    const allRelationsToInsert: Array<{
      rel: RelationTriple;
      isStagedPreset: boolean;
      presetId: string | null;
      idx: number;
    }> = [
      ...INITIAL_RELATIONS.map((rel, idx) => ({
        rel,
        isStagedPreset: false,
        presetId: null,
        idx,
      })),
      ...STAGED_PRESET_SOURCES.flatMap((preset) =>
        preset.relations.map((rel) => ({
          rel,
          isStagedPreset: true,
          presetId: preset.presetId,
          idx: 0,
        })),
      ).map((entry, idx) => ({
        ...entry,
        idx: INITIAL_RELATIONS.length + idx,
      })),
    ];

    await tx.insert(schema.relationTriples).values(
      allRelationsToInsert.map(({ rel, isStagedPreset, presetId, idx }) => ({
        id: rel.id,
        projectId: CASE_04_PROJECT_ID,
        relationTypeId: rel.relationTypeId,
        fromNodeId: rel.fromNodeId,
        toNodeId: rel.toNodeId,
        edgeNature:
          rel.edgeNature ??
          (rel.relationTypeId === 'RT-CONTRADICTS'
            ? 'tension'
            : rel.status === 'suggested' || rel.trustTier === 'high_stakes'
            ? 'hypothesis'
            : 'observed'),
        status: rel.status,
        trustTier: rel.trustTier,
        evidenceNote: rel.evidenceNote,
        judgmentReason: rel.judgmentReason ?? null,
        confidence: rel.confidence,
        sourceIds: rel.sourceIds.map(storedId),
        active: true,
        origin: 'seed' as const,
        isStagedPreset,
        presetId,
        createdAt: new Date(baseEpoch + 4000 + idx),
        updatedAt: new Date(baseEpoch + 4000 + idx),
      })),
    );

    const tripleSliceRows: Array<typeof schema.tripleSlices.$inferInsert> = [];
    for (const { rel } of allRelationsToInsert) {
      rel.sliceIds.forEach((sliceId, sortIdx) => {
        const sourceId = sliceSourceMap.get(sliceId) ?? rel.sourceIds[0]!;
        tripleSliceRows.push({
          id: `TS-${rel.id}-${storedId(sliceId)}`,
          projectId: CASE_04_PROJECT_ID,
          tripleId: rel.id,
          sliceId: storedId(sliceId),
          sourceId: storedId(sourceId),
          sortOrder: sortIdx,
        });
      });
    }
    await tx.insert(schema.tripleSlices).values(tripleSliceRows);

    // 11. Initial v1 Framework Artifact
    await tx.insert(schema.artifacts).values({
      id: 'ART-CASE04-V1',
      projectId: CASE_04_PROJECT_ID,
      kind: 'framework',
      versionNo: 1,
      parentArtifactId: null,
      customPrompt: null,
      title: refArtifact.title,
      subtitle: refArtifact.subtitle,
      generatedAtVersion: refArtifact.generatedAtVersion,
      groundedNodeCount: refArtifact.groundedNodeCount,
      groundedEdgeCount: refArtifact.groundedEdgeCount,
      sectionsJson: refArtifact.sections,
      evidenceGapsJson: refArtifact.evidenceGaps,
      markdownContent: refMarkdown,
      createdAt: new Date(baseEpoch + 5000),
    });

    // 12. Initial Agent Message MSG-01
    await tx.insert(schema.agentMessages).values(
      INITIAL_AGENT_MESSAGES.map((msg, idx) => ({
        id: msg.id,
        projectId: CASE_04_PROJECT_ID,
        role: msg.role,
        timestamp: msg.timestamp,
        stage: 'sources' as const,
        text: msg.text,
        actionsJson: msg.actions ? [...msg.actions] : null,
        pageUpdateJson: msg.pageUpdate ?? null,
        artifactId: null,
        artifactSnapshotJson: null,
        artifactMarkdown: null,
        modelSetupCard: false,
        sortOrder: idx,
        createdAt: new Date(baseEpoch + 6000 + idx),
      })),
    );

    return { seeded: true, projectId: CASE_04_PROJECT_ID };
  });
  invalidateActiveProjectIdCache(db);
  return result;
}

/**
 * Idempotent first-boot auto-seeder: seeds Case #04 only when `projects` table is empty.
 */
export async function seedCase04IfEmpty(
  db: AppDatabase,
): Promise<{ seeded: boolean; projectId: string }> {
  return seedCase04(db, { makeActive: true, onlyIfEmpty: true });
}

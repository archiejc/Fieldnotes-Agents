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
  type ProjectSource,
  type SourceAnchorKind,
} from '../../src/domain/data';
import type { AnchorStructuredPayloadJson } from '../../src/domain/apiTypes';
import { createInitialStudioState, formatArtifactAsMarkdown } from '../../src/domain/workspace';
import { EMBEDDING_DIMENSIONS, normalizeEmbeddingTo768 } from '../skills/types';
import type { AppDatabase } from './client';
import * as schema from './schema';
import { invalidateActiveProjectIdCache, lockProjectLifecycle } from './workspaceHydrator';

export { CASE_04_PROJECT_ID };
export const DETERMINISTIC_EMBEDDING_SPACE_ID = 'deterministic-hash-768';

const SEED_EXT_MIMES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.mp4': 'video/mp4',
};

const SEED_MODALITY_MIMES: Record<ProjectSource['modality'], string> = {
  document: 'application/pdf',
  audio: 'audio/mpeg',
  image: 'image/jpeg',
  video: 'video/mp4',
};

/** Deterministic signed feature-hashing 768-d embedding generator for offline Case #04 seed data. */
export function computeDeterministicTextEmbedding768(text: string): number[] {
  const raw = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const cleaned = (text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!cleaned) return raw;

  const words = cleaned.split(/[^a-z0-9#\u4e00-\u9fff]+/).filter(Boolean);
  const features: Array<[string, number]> = [];
  for (let i = 0; i < words.length; i++) {
    features.push([`w:${words[i]}`, 2.0]);
    if (i + 1 < words.length) features.push([`bg:${words[i]}_${words[i + 1]}`, 1.5]);
  }
  const compact = cleaned.slice(0, 240);
  for (let i = 0; i <= compact.length - 3; i++) {
    features.push([`c3:${compact.slice(i, i + 3)}`, 0.4]);
  }
  for (const [token, weight] of features) {
    const digest = crypto.createHash('sha256').update(token).digest();
    raw[digest.readUInt16BE(0) % EMBEDDING_DIMENSIONS] += ((digest[2] & 1) === 0 ? 1 : -1) * weight;
    raw[digest.readUInt16BE(4) % EMBEDDING_DIMENSIONS] += ((digest[6] & 1) === 0 ? 1 : -1) * (weight * 0.5);
  }
  return normalizeEmbeddingTo768(raw);
}

function inferSeedMimeType(filename: string, modality: ProjectSource['modality']): string {
  const lower = filename.toLowerCase();
  for (const [ext, mime] of Object.entries(SEED_EXT_MIMES)) {
    if (lower.endsWith(ext)) return mime;
  }
  return SEED_MODALITY_MIMES[modality];
}

function buildAnchorsForSource(
  projectId: string,
  src: ProjectSource,
  baseTs: number,
): Array<typeof schema.sourceAnchors.$inferInsert> {
  const rows: Array<typeof schema.sourceAnchors.$inferInsert> = [];
  let sortOrder = 0;
  const push = (row: Omit<typeof schema.sourceAnchors.$inferInsert, 'projectId' | 'sourceId' | 'sortOrder' | 'createdAt'>) => {
    rows.push({ ...row, projectId, sourceId: src.id, sortOrder: sortOrder++, createdAt: new Date(baseTs + sortOrder) });
  };

  for (const kf of src.keyframes ?? []) {
    push({
      id: kf.id, anchorKind: 'video_keyframe', pageNo: null, locator: kf.locator,
      startSec: kf.timestampSec, endSec: null, bboxJson: null, speaker: null,
      rawText: kf.caption, structuredPayloadJson: { scene: kf.scene },
    });
  }
  for (const reg of src.regions ?? []) {
    push({
      id: reg.id, anchorKind: 'image_region', pageNo: null, locator: reg.label,
      startSec: null, endSec: null, bboxJson: { x: reg.x, y: reg.y, w: reg.w, h: reg.h },
      speaker: null, rawText: reg.caption, structuredPayloadJson: null,
    });
  }
  for (const seg of src.segments ?? []) {
    const pageMatch = /^(?:Page\s+|第\s*)(\d+)/i.exec(seg.locator);
    let anchorKind: SourceAnchorKind = 'paragraph';
    let structuredPayloadJson: AnchorStructuredPayloadJson | null = null;
    if (/Footnote|脚注/i.test(seg.locator)) anchorKind = 'footnote';
    else if (/Table\s*\d+|表\s*\d+/i.test(seg.locator)) anchorKind = 'table';
    else if (seg.speaker && src.modality === 'document') anchorKind = 'speaker_turn';
    else if (src.modality === 'audio' && /clicking|咔嗒/i.test(seg.text)) {
      anchorKind = 'audio_event';
      structuredPayloadJson = { acousticEvent: '0.1 Hz 继电器未吸合咔嗒声' };
    } else if (src.modality === 'audio' || src.modality === 'video') {
      anchorKind = 'audio_segment';
    }
    push({
      id: seg.id, anchorKind, pageNo: pageMatch ? Number(pageMatch[1]) : null, locator: seg.locator,
      startSec: seg.startTimeSec ?? null, endSec: seg.endTimeSec ?? null, bboxJson: null,
      speaker: seg.speaker ?? null, rawText: seg.text, structuredPayloadJson,
    });
  }
  return rows;
}

async function allocateCase04Ids(tx: AppDatabase): Promise<(id: string) => string> {
  const sourceIds = [
    ...INITIAL_SOURCES.map((s) => s.id),
    ...STAGED_PRESET_SOURCES.map((p) => p.source.id),
  ];
  const sliceIds = [
    ...INITIAL_SLICES.map((s) => s.id),
    ...STAGED_PRESET_SOURCES.flatMap((p) => p.slices.map((s) => s.id)),
  ];
  await tx.execute(sql`LOCK TABLE sources, source_anchors, data_slices, project_themes IN SHARE ROW EXCLUSIVE MODE`);
  for (let ns = 0; ; ns++) {
    const storedId = (id: string) => case04StoredId(id, ns);
    const [src] = await tx.select({ id: schema.sources.id }).from(schema.sources)
      .where(inArray(schema.sources.id, sourceIds.map(storedId))).limit(1);
    if (src) continue;
    const [sl] = await tx.select({ id: schema.dataSlices.id }).from(schema.dataSlices)
      .where(inArray(schema.dataSlices.id, sliceIds.map(storedId))).limit(1);
    if (!sl) return storedId;
  }
}

export async function seedCase04(
  db: AppDatabase,
  opts: { makeActive?: boolean; onlyIfEmpty?: boolean } = {},
): Promise<{ seeded: boolean; projectId: string }> {
  invalidateActiveProjectIdCache(db);
  const result = await db.transaction(async (tx) => {
    await lockProjectLifecycle(tx);
    const existingProjects = await tx
      .select({ id: schema.projects.id, isActive: schema.projects.isActive })
      .from(schema.projects);
    const existingActive = existingProjects.find((p) => p.isActive);
    if (opts.onlyIfEmpty && existingProjects.length) {
      return { seeded: false, projectId: (existingActive ?? existingProjects[0]!).id };
    }
    if (existingProjects.some((p) => p.id === CASE_04_PROJECT_ID)) {
      return { seeded: false, projectId: CASE_04_PROJECT_ID };
    }

    const storedId = await allocateCase04Ids(tx);
    const shouldActivate = opts.makeActive ?? !existingActive;
    const refState = createInitialStudioState();
    const refArtifact = refState.generatedArtifact!;
    const refMarkdown = formatArtifactAsMarkdown(refState, refArtifact).replace(/\b(?:SRC|SLC)-\d+\b/g, storedId);
    const baseEpoch = Date.UTC(2026, 5, 20, 22, 50, 0, 0);
    const tsAt = (offset: number) => new Date(baseEpoch + offset);

    if (shouldActivate && existingActive) await tx.update(schema.projects).set({ isActive: false });

    await tx.insert(schema.projects).values({
      id: CASE_04_PROJECT_ID,
      title: CASE_DOSSIER_TITLE,
      description: 'FieldNotes · 案例 #04：东巷夜间行人绕行、#07 号路灯持续熄灭与 R-04 壁挂继电箱故障审计。',
      caseDossierTitle: CASE_DOSSIER_TITLE,
      isCase04Seed: true,
      isActive: shouldActivate,
      activeStage: 'sources',
      activeLensId: 'balanced',
      ontologyColdStart: false,
      schemaVersion: 1,
      embeddingModelId: DETERMINISTIC_EMBEDDING_SPACE_ID,
      uiStateJson: {
        sourcesSubPage: 'curation', highlightedSliceId: null, sourceFilterId: null,
        curateModalityFilter: null, curateSignalFilterId: null, activeSliceTheme: 'all',
        activeThemeSlug: 'all', sourcesSidebarCollapsed: false, selectedGraphItemId: 'REL-05',
        graphCanvasFilter: null, includeSuggestedInGraph: true, activeArtifactKind: 'framework',
        customSynthesisPrompt: '', dismissedNudgeIds: [], agentDrawerOpen: false,
        addSourceModalOpen: false, notice: '', seq: 100,
      },
      createdAt: tsAt(0),
      updatedAt: tsAt(0),
    });

    const allSources = [
      ...INITIAL_SOURCES.map((src) => ({ src, isStagedPreset: false, presetId: null as string | null })),
      ...STAGED_PRESET_SOURCES.map((p) => ({ src: p.source, isStagedPreset: true, presetId: p.presetId })),
    ];
    const anchorRows: Array<typeof schema.sourceAnchors.$inferInsert> = [];
    await tx.insert(schema.sources).values(
      allSources.map(({ src, isStagedPreset, presetId }, sortOrder) => {
        const id = storedId(src.id);
        anchorRows.push(...buildAnchorsForSource(CASE_04_PROJECT_ID, { ...src, id }, baseEpoch + sortOrder * 100));
        return {
          id, projectId: CASE_04_PROJECT_ID, title: src.title, filename: src.filename,
          modality: src.modality, mimeType: inferSeedMimeType(src.filename, src.modality),
          blobKey: null, hasBlob: false, sizeBytes: null, mediaUrl: null, imageUrl: src.imageUrl ?? null,
          included: src.included, isStagedPreset, presetId, meta: src.meta, summary: src.summary,
          dateRecorded: src.dateRecorded, durationSec: src.durationSec ?? null,
          waveformJson: src.waveform ? [...src.waveform] : null,
          ingestStatus: 'ready' as const, ingestError: null, sortOrder,
          createdAt: tsAt(sortOrder * 100), updatedAt: tsAt(sortOrder * 100),
        };
      }),
    );
    await tx.insert(schema.sourceAnchors).values(anchorRows);

    await tx.insert(schema.projectThemes).values(
      CASE_04_THEMES.map((t, idx) => ({
        id: t.id, projectId: CASE_04_PROJECT_ID, slug: t.slug, label: t.label,
        takeaway: t.takeaway, description: t.description, origin: t.origin,
        sortOrder: idx, createdAt: tsAt(idx), updatedAt: tsAt(idx),
      })),
    );

    const allSlices = [
      ...INITIAL_SLICES.map((slice) => ({ slice, isStagedPreset: false, presetId: null as string | null })),
      ...STAGED_PRESET_SOURCES.flatMap((p) => p.slices.map((slice) => ({ slice, isStagedPreset: true, presetId: p.presetId }))),
    ];
    await tx.insert(schema.dataSlices).values(
      allSlices.map(({ slice, isStagedPreset, presetId }, sortOrder) => ({
        id: storedId(slice.id), projectId: CASE_04_PROJECT_ID, sourceId: storedId(slice.sourceId),
        anchorId: slice.anchorId, method: slice.method, locator: slice.locator,
        headline: slice.headline, summary: slice.summary,
        fieldsJson: slice.fields.map((f) => ({ label: f.label, value: f.value })),
        signals: [...slice.signals], themeIds: [...slice.themes], epistemicBoundary: slice.boundary,
        rawQuote: slice.rawQuote ?? null, highlightSpan: slice.highlightSpan ?? null,
        audioRangeJson: slice.audioRangeSec ? ([...slice.audioRangeSec] as [number, number]) : null,
        videoRangeJson: slice.videoRangeSec ? ([...slice.videoRangeSec] as [number, number]) : null,
        regionId: slice.regionId ?? null, keyframeId: slice.keyframeId ?? null,
        focused: slice.focused, isStagedPreset, presetId,
        embedding: computeDeterministicTextEmbedding768(
          [slice.headline, slice.summary, slice.rawQuote ?? '', slice.signals.join(' '), slice.themes.join(' '), slice.boundary]
            .filter(Boolean).join(' — '),
        ),
        embeddingSpaceId: DETERMINISTIC_EMBEDDING_SPACE_ID,
        sortOrder, createdAt: tsAt(1000 + sortOrder), updatedAt: tsAt(1000 + sortOrder),
      })),
    );

    const baseEntities = ONTOLOGY_LENSES.balanced.entityTypes;
    const baseRelations = ONTOLOGY_LENSES.balanced.relationTypes;
    const baseEntityMap = new Map(baseEntities.map((et) => [et.id, et]));
    const baseRelationMap = new Map(baseRelations.map((rt) => [rt.id, rt]));

    await tx.insert(schema.ontologyEntityTypes).values(
      baseEntities.map((et, idx) => ({
        id: et.id, projectId: CASE_04_PROJECT_ID, name: et.name, color: et.color,
        description: et.description, examples: et.examples, origin: et.origin,
        sortOrder: idx, createdAt: tsAt(idx), updatedAt: tsAt(idx),
      })),
    );
    await tx.insert(schema.ontologyRelationTypes).values(
      baseRelations.map((rt, idx) => ({
        id: rt.id, projectId: CASE_04_PROJECT_ID, name: rt.name, label: rt.label,
        fromTypeId: rt.fromTypeId, toTypeId: rt.toTypeId, description: rt.description,
        isSymmetric: Boolean(rt.isSymmetric), origin: rt.origin,
        sortOrder: idx, createdAt: tsAt(idx), updatedAt: tsAt(idx),
      })),
    );
    await tx.insert(schema.ontologyLenses).values(
      CASE_04_LENSES.map((lens, idx) => ({
        id: `case04-lens-${lens.slug ?? lens.id}`, projectId: CASE_04_PROJECT_ID,
        slug: lens.slug ?? lens.id, name: lens.name, shortLabel: lens.shortLabel,
        tagline: lens.tagline, description: lens.description, origin: 'seed' as const,
        sortOrder: idx, createdAt: tsAt(idx), updatedAt: tsAt(idx),
      })),
    );

    const membershipRows: Array<typeof schema.lensTypeMemberships.$inferInsert> = [];
    for (const lens of CASE_04_LENSES) {
      const slug = lens.slug ?? lens.id;
      const lensId = `case04-lens-${slug}`;
      lens.entityTypes.forEach((et, idx) => {
        const base = baseEntityMap.get(et.id)!;
        membershipRows.push({
          id: `ltm-${slug}-ent-${et.id}`, projectId: CASE_04_PROJECT_ID, lensId, memberKind: 'entity',
          entityTypeId: et.id, relationTypeId: null,
          overrideName: et.name !== base.name ? et.name : null, overrideLabel: null,
          overrideDescription: et.description !== base.description ? et.description : null,
          overrideExamples: et.examples !== base.examples ? et.examples : null, sortOrder: idx,
        });
      });
      lens.relationTypes.forEach((rt, idx) => {
        const base = baseRelationMap.get(rt.id)!;
        membershipRows.push({
          id: `ltm-${slug}-rel-${rt.id}`, projectId: CASE_04_PROJECT_ID, lensId, memberKind: 'relation',
          entityTypeId: null, relationTypeId: rt.id,
          overrideName: rt.name !== base.name ? rt.name : null,
          overrideLabel: rt.label !== base.label ? rt.label : null,
          overrideDescription: rt.description !== base.description ? rt.description : null,
          overrideExamples: null, sortOrder: idx,
        });
      });
    }
    await tx.insert(schema.lensTypeMemberships).values(membershipRows);

    await tx.insert(schema.canonicalNodes).values(
      CASE_04_INITIAL_NODES.map((n, idx) => ({
        id: n.id, projectId: CASE_04_PROJECT_ID, canonicalName: n.canonicalName,
        aliases: n.aliases ? [...n.aliases] : [], primaryTypeId: n.primaryTypeId,
        description: n.description ?? '', layoutX: n.layoutX, layoutY: n.layoutY, mergedIntoId: null,
        embedding: computeDeterministicTextEmbedding768(`${n.canonicalName} ${(n.aliases ?? []).join(' ')} ${n.description ?? ''}`),
        embeddingSpaceId: DETERMINISTIC_EMBEDDING_SPACE_ID,
        createdAt: tsAt(2000 + idx), updatedAt: tsAt(2000 + idx),
      })),
    );

    const allMentions = [
      ...INITIAL_MENTIONS.map((mention) => ({ mention, isStagedPreset: false, presetId: null as string | null })),
      ...STAGED_PRESET_SOURCES.flatMap((p) => p.mentions.map((mention) => ({ mention, isStagedPreset: true, presetId: p.presetId }))),
    ];
    await tx.insert(schema.entityMentions).values(
      allMentions.map(({ mention: m, isStagedPreset, presetId }, idx) => ({
        id: m.id, projectId: CASE_04_PROJECT_ID, canonicalNodeId: m.canonicalNodeId,
        canonicalName: m.canonicalName, entityTypeId: m.entityTypeId, sourceId: storedId(m.sourceId),
        sliceId: m.sliceId ? storedId(m.sliceId) : null,
        anchorId: m.anchorId ?? m.segmentId ?? m.regionId ?? null,
        segmentId: m.segmentId ?? null, regionId: m.regionId ?? null,
        locator: m.locator, excerpt: m.excerpt, confidence: m.confidence,
        rationale: m.rationale, status: m.status, isStagedPreset, presetId,
        createdAt: tsAt(3000 + idx), updatedAt: tsAt(3000 + idx),
      })),
    );

    const sliceSourceMap = new Map(allSlices.map(({ slice }) => [slice.id, slice.sourceId]));
    const allRelations = [
      ...INITIAL_RELATIONS.map((rel) => ({ rel, isStagedPreset: false, presetId: null as string | null })),
      ...STAGED_PRESET_SOURCES.flatMap((p) => p.relations.map((rel) => ({ rel, isStagedPreset: true, presetId: p.presetId }))),
    ];
    await tx.insert(schema.relationTriples).values(
      allRelations.map(({ rel, isStagedPreset, presetId }, idx) => ({
        id: rel.id, projectId: CASE_04_PROJECT_ID, relationTypeId: rel.relationTypeId,
        fromNodeId: rel.fromNodeId, toNodeId: rel.toNodeId,
        edgeNature: rel.edgeNature ?? (
          rel.relationTypeId === 'RT-CONTRADICTS' ? 'tension'
            : rel.status === 'suggested' || rel.trustTier === 'high_stakes' ? 'hypothesis' : 'observed'
        ),
        status: rel.status, trustTier: rel.trustTier, evidenceNote: rel.evidenceNote,
        judgmentReason: rel.judgmentReason ?? null, confidence: rel.confidence,
        sourceIds: rel.sourceIds.map(storedId), active: true, origin: 'seed' as const,
        isStagedPreset, presetId, createdAt: tsAt(4000 + idx), updatedAt: tsAt(4000 + idx),
      })),
    );
    await tx.insert(schema.tripleSlices).values(
      allRelations.flatMap(({ rel }) =>
        rel.sliceIds.map((sliceId, sortOrder) => ({
          id: `TS-${rel.id}-${storedId(sliceId)}`,
          projectId: CASE_04_PROJECT_ID,
          tripleId: rel.id,
          sliceId: storedId(sliceId),
          sourceId: storedId(sliceSourceMap.get(sliceId) ?? rel.sourceIds[0]!),
          sortOrder,
        })),
      ),
    );

    await tx.insert(schema.artifacts).values({
      id: 'ART-CASE04-V1', projectId: CASE_04_PROJECT_ID, kind: 'framework', versionNo: 1,
      parentArtifactId: null, customPrompt: null, title: refArtifact.title, subtitle: refArtifact.subtitle,
      generatedAtVersion: refArtifact.generatedAtVersion,
      groundedNodeCount: refArtifact.groundedNodeCount, groundedEdgeCount: refArtifact.groundedEdgeCount,
      sectionsJson: refArtifact.sections, evidenceGapsJson: refArtifact.evidenceGaps,
      markdownContent: refMarkdown, createdAt: tsAt(5000),
    });
    await tx.insert(schema.agentMessages).values(
      INITIAL_AGENT_MESSAGES.map((msg, idx) => ({
        id: msg.id, projectId: CASE_04_PROJECT_ID, role: msg.role, timestamp: msg.timestamp,
        stage: 'sources' as const, text: msg.text,
        actionsJson: msg.actions ? [...msg.actions] : null, pageUpdateJson: msg.pageUpdate ?? null,
        artifactId: null, artifactSnapshotJson: null, artifactMarkdown: null,
        modelSetupCard: false, sortOrder: idx, createdAt: tsAt(6000 + idx),
      })),
    );

    return { seeded: true, projectId: CASE_04_PROJECT_ID };
  });
  invalidateActiveProjectIdCache(db);
  return result;
}

export async function seedCase04IfEmpty(db: AppDatabase): Promise<{ seeded: boolean; projectId: string }> {
  return seedCase04(db, { makeActive: true, onlyIfEmpty: true });
}

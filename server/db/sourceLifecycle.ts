import crypto from 'node:crypto';
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type {
  DuplicateSourceGroup,
  DuplicateSourceInfo,
  SourceModality,
  TrashedSourceItem,
} from '../../src/domain/apiTypes';
import type { StudioState } from '../../src/domain/workspace';
import type { BlobStorageAdapter } from '../storage/blobStorage';
import type { AppDatabase } from './client';
import { isPlainRecord, ProjectNotFoundError, SourceNotFoundError } from './hydratorShared';
import * as schema from './schema';
import { hydrateWorkspaceState } from './workspaceHydrator';

export class DuplicateSourceError extends Error {
  public readonly statusCode = 409;
  public readonly code = 'DUPLICATE_SOURCE' as const;
  public readonly contentSha256: string;
  public readonly existingSource: DuplicateSourceInfo;

  constructor(existingSource: DuplicateSourceInfo, contentSha256: string, message?: string) {
    super(
      message ??
        `Source "${existingSource.title}" (${existingSource.id}, ${existingSource.sliceCount} slice(s)) already contains the same file content.`,
    );
    this.name = 'DuplicateSourceError';
    this.existingSource = existingSource;
    this.contentSha256 = contentSha256;
  }
}

export class SourceNotTrashedError extends Error {
  public readonly statusCode = 409;
  public readonly code = 'SOURCE_NOT_TRASHED' as const;
  public readonly sourceId: string;
  public readonly title: string;

  constructor(sourceId: string, title: string) {
    super(`Source "${title}" (${sourceId}) is already active and not in trash.`);
    this.name = 'SourceNotTrashedError';
    this.sourceId = sourceId;
    this.title = title;
  }
}

export class TrashEmptyError extends Error {
  public readonly statusCode = 404;
  public readonly code = 'TRASH_EMPTY' as const;

  constructor(projectId: string) {
    super(`No deleted sources found in trash for project "${projectId}".`);
    this.name = 'TrashEmptyError';
  }
}

export class SourceTargetConflictError extends Error {
  public readonly statusCode = 409;
  public readonly code: 'SOURCE_MODIFIED_CONCURRENTLY' | 'SOURCE_DELETED_CONCURRENTLY';
  public readonly sourceId: string;

  constructor(
    sourceId: string,
    code: 'SOURCE_MODIFIED_CONCURRENTLY' | 'SOURCE_DELETED_CONCURRENTLY' = 'SOURCE_MODIFIED_CONCURRENTLY',
    message?: string,
  ) {
    super(
      message ??
        (code === 'SOURCE_DELETED_CONCURRENTLY'
          ? `Target source "${sourceId}" was deleted while processing. Operation aborted without modifying workspace.`
          : `Target source "${sourceId}" changed concurrently while processing. Operation aborted to preserve the newer version.`),
    );
    this.name = 'SourceTargetConflictError';
    this.code = code;
    this.sourceId = sourceId;
  }
}

export class SourceRestoreBatchMismatchError extends Error {
  public readonly statusCode = 409;
  public readonly code = 'RESTORE_BATCH_MISMATCH' as const;
  public readonly sourceId: string;

  constructor(sourceId: string, message?: string) {
    super(message ?? `Undo token for source "${sourceId}" is stale and does not match the current trash entry.`);
    this.name = 'SourceRestoreBatchMismatchError';
    this.sourceId = sourceId;
  }
}

export class SourceRestoreAmbiguousError extends Error {
  public readonly statusCode = 409;
  public readonly code = 'SOURCE_RESTORE_AMBIGUOUS' as const;
  public readonly query: string;
  public readonly candidates: Array<{ id: string; title: string; filename: string; deletedAt: string }>;

  constructor(
    query: string,
    candidates: Array<{ id: string; title: string; filename: string; deletedAt: string }>,
    message?: string,
  ) {
    super(message ?? `Trash query "${query}" matched ${candidates.length} deleted sources. Specify an exact source ID.`);
    this.name = 'SourceRestoreAmbiguousError';
    this.query = query;
    this.candidates = candidates;
  }
}

export interface ConfirmedDuplicateDeleteEntry {
  sourceId: string;
  title: string;
  keptSourceId: string;
  keptTitle: string;
  sliceCount: number;
  orphanNodeCount: number;
  orphanEdgeCount: number;
  deletedAt: string;
}

export interface BatchDeleteConfirmedDuplicatesResult {
  deleted: ConfirmedDuplicateDeleteEntry[];
  suspectedGroups: DuplicateSourceGroup[];
  totalActiveSources: number;
  workspace: StudioState;
}

export function computeBufferSha256(buf: Buffer | Uint8Array | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export interface ActiveDuplicateMatch extends DuplicateSourceInfo {
  blobKey: string | null;
}

export interface SoftDeleteSourceResult {
  sourceId: string;
  title: string;
  sliceCount: number;
  orphanNodeCount: number;
  orphanEdgeCount: number;
  deletedAt: string;
  workspace: StudioState;
}

export interface PermanentDeleteSourceResult {
  sourceId: string;
  title: string;
  sliceCount: number;
  orphanNodeCount: number;
  orphanEdgeCount: number;
  blobReclaimed: boolean;
  evictedBlobKey: string | null;
  workspace: StudioState;
}

export interface RestoreSourceResult {
  sourceId: string;
  title: string;
  sliceCount: number;
  restoredNodeCount: number;
  restoredEdgeCount: number;
  workspace: StudioState;
}

export interface EmptyTrashResult {
  deletedCount: number;
  deletedSourceIds: string[];
  blobsReclaimed: number;
  evictedBlobKeys: Array<{ sourceId: string; blobKey: string | null }>;
  workspace: StudioState;
}

export interface DuplicateScanResult {
  duplicateGroups: DuplicateSourceGroup[];
  totalActiveSources: number;
  duplicateSourceCount: number;
}

type DbOrTx = AppDatabase;

async function assertProjectExists(db: DbOrTx, projectId: string): Promise<typeof schema.projects.$inferSelect> {
  const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).limit(1);
  if (!project) throw new ProjectNotFoundError(projectId);
  return project;
}

async function lockProjectCuration(tx: DbOrTx, projectId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('fieldnotes:curation'), hashtext(${projectId}))`);
}

async function countSlicesBySourceIds(
  db: DbOrTx,
  projectId: string,
  sourceIds: ReadonlyArray<string>,
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (sourceIds.length === 0) return counts;
  const rows = await db
    .select({ sourceId: schema.dataSlices.sourceId, count: sql<number>`count(*)::int` })
    .from(schema.dataSlices)
    .where(and(
      eq(schema.dataSlices.projectId, projectId),
      eq(schema.dataSlices.isStagedPreset, false),
      inArray(schema.dataSlices.sourceId, [...sourceIds]),
    ))
    .groupBy(schema.dataSlices.sourceId);
  for (const r of rows) counts.set(r.sourceId, Number(r.count ?? 0));
  return counts;
}

function resetUiRefsForDeletedSources(
  rawUi: schema.ProjectUiStateJson | null | undefined,
  deletedSourceIds: ReadonlySet<string>,
  deletedSliceIds: ReadonlySet<string>,
): schema.ProjectUiStateJson {
  const nextUi: schema.ProjectUiStateJson = isPlainRecord(rawUi) ? { ...rawUi } : {};
  if (nextUi.sourceFilterId && deletedSourceIds.has(nextUi.sourceFilterId)) {
    nextUi.sourceFilterId = null;
  }
  if (nextUi.highlightedSliceId && deletedSliceIds.has(nextUi.highlightedSliceId)) {
    nextUi.highlightedSliceId = null;
  }
  if (typeof nextUi.seq === 'number' && Number.isFinite(nextUi.seq)) {
    nextUi.seq += 1;
  }
  return nextUi;
}

async function resolveSourceSha256(
  db: AppDatabase,
  blobStorage: BlobStorageAdapter | null,
  projectId: string,
  row: { id: string; blobKey: string | null; contentSha256: string | null },
  mode: 'read' | 'backfill',
): Promise<string | null> {
  if (row.contentSha256) return row.contentSha256.trim().toLowerCase();
  if (!blobStorage || !row.blobKey) return null;
  try {
    const { buffer } = await blobStorage.readBlobBuffer(projectId, row.blobKey);
    const computed = computeBufferSha256(buffer);
    if (mode === 'read') return computed;
    await db
      .update(schema.sources)
      .set({ contentSha256: computed })
      .where(and(
        eq(schema.sources.projectId, projectId),
        eq(schema.sources.id, row.id),
        eq(schema.sources.blobKey, row.blobKey),
        isNull(schema.sources.contentSha256),
      ));
    return computed;
  } catch {
    return null;
  }
}

export async function isBlobReferencedAnywhere(
  db: AppDatabase,
  blobKey: string,
): Promise<boolean> {
  const cleanKey = (blobKey ?? '').trim();
  if (!cleanKey) return false;
  // Cross-project check across ALL states (active + trashed + staged).
  const rows = await db
    .select({ id: schema.sources.id })
    .from(schema.sources)
    .where(eq(schema.sources.blobKey, cleanKey))
    .limit(1);
  return rows.length > 0;
}

export async function findActiveDuplicateBySha256(
  db: AppDatabase,
  blobStorage: BlobStorageAdapter | null,
  projectId: string,
  contentSha256: string,
  opts?: { excludeSourceId?: string | null; backfillLegacyBlobs?: boolean },
): Promise<ActiveDuplicateMatch | null> {
  const targetSha = (contentSha256 ?? '').trim().toLowerCase();
  if (!targetSha) return null;

  const excludeId = opts?.excludeSourceId?.trim() || null;
  const rows = await db
    .select({
      id: schema.sources.id,
      title: schema.sources.title,
      filename: schema.sources.filename,
      modality: schema.sources.modality,
      blobKey: schema.sources.blobKey,
      contentSha256: schema.sources.contentSha256,
    })
    .from(schema.sources)
    .where(and(
      eq(schema.sources.projectId, projectId),
      eq(schema.sources.isStagedPreset, false),
      isNull(schema.sources.deletedAt),
    ))
    .orderBy(asc(schema.sources.createdAt), asc(schema.sources.id));

  const candidates = excludeId ? rows.filter((r) => r.id !== excludeId) : rows;
  let matched = candidates.find((r) => r.contentSha256?.trim().toLowerCase() === targetSha) ?? null;

  if (!matched && opts?.backfillLegacyBlobs !== false && blobStorage) {
    // Only backfill from reliable stored blob bytes — never from anchor/slice text.
    for (const row of candidates) {
      if (row.contentSha256 || !row.blobKey) continue;
      const computed = await resolveSourceSha256(db, blobStorage, projectId, row, 'backfill');
      if (computed === targetSha) {
        matched = row;
        break;
      }
    }
  }

  if (!matched) return null;
  const sliceCounts = await countSlicesBySourceIds(db, projectId, [matched.id]);
  return {
    id: matched.id,
    title: matched.title,
    filename: matched.filename,
    modality: matched.modality,
    sliceCount: sliceCounts.get(matched.id) ?? 0,
    blobKey: matched.blobKey ?? null,
  };
}

async function buildSuspectedLegacyGroups(
  db: DbOrTx,
  projectId: string,
  legacyNoHash: Array<{
    id: string;
    title: string;
    filename: string;
    modality: SourceModality;
    createdAt: Date;
  }>,
  sliceCounts: Map<string, number>,
): Promise<DuplicateSourceGroup[]> {
  if (legacyNoHash.length < 2) return [];
  const anchorRows = await db
    .select({ sourceId: schema.sourceAnchors.sourceId, rawText: schema.sourceAnchors.rawText })
    .from(schema.sourceAnchors)
    .where(and(
      eq(schema.sourceAnchors.projectId, projectId),
      inArray(schema.sourceAnchors.sourceId, legacyNoHash.map((r) => r.id)),
    ))
    .orderBy(asc(schema.sourceAnchors.sortOrder), asc(schema.sourceAnchors.id));

  const anchorTextBySource = new Map<string, string[]>();
  for (const a of anchorRows) {
    const arr = anchorTextBySource.get(a.sourceId);
    if (arr) arr.push(a.rawText ?? '');
    else anchorTextBySource.set(a.sourceId, [a.rawText ?? '']);
  }

  const byLegacyKey = new Map<string, typeof legacyNoHash>();
  for (const row of legacyNoHash) {
    const rawJoined = (anchorTextBySource.get(row.id) ?? []).join('\n');
    if (!rawJoined) continue;
    const normTitle = row.title.trim().toLowerCase();
    const normFilename = row.filename.trim().toLowerCase();
    const key = `${normTitle}\0${normFilename}\0${rawJoined}`;
    const list = byLegacyKey.get(key);
    if (list) list.push(row);
    else byLegacyKey.set(key, [row]);
  }

  const groups: DuplicateSourceGroup[] = [];
  for (const members of byLegacyKey.values()) {
    if (members.length < 2) continue;
    groups.push({
      matchKind: 'title_filename',
      suspected: true,
      count: members.length,
      sources: members.map((row) => ({
        id: row.id,
        title: row.title,
        filename: row.filename,
        modality: row.modality,
        sliceCount: sliceCounts.get(row.id) ?? 0,
        createdAt: row.createdAt.toISOString(),
      })),
    });
  }
  return groups;
}

export async function findDuplicateSourceGroupsInProject(
  db: AppDatabase,
  blobStorage: BlobStorageAdapter | null,
  projectId: string,
): Promise<DuplicateScanResult> {
  await assertProjectExists(db, projectId);
  const activeRows = await db
    .select({
      id: schema.sources.id,
      title: schema.sources.title,
      filename: schema.sources.filename,
      modality: schema.sources.modality,
      blobKey: schema.sources.blobKey,
      contentSha256: schema.sources.contentSha256,
      createdAt: schema.sources.createdAt,
    })
    .from(schema.sources)
    .where(and(
      eq(schema.sources.projectId, projectId),
      eq(schema.sources.isStagedPreset, false),
      isNull(schema.sources.deletedAt),
    ))
    .orderBy(asc(schema.sources.createdAt), asc(schema.sources.id));

  if (activeRows.length === 0) {
    return { duplicateGroups: [], totalActiveSources: 0, duplicateSourceCount: 0 };
  }

  const sliceCounts = await countSlicesBySourceIds(db, projectId, activeRows.map((r) => r.id));
  const shaBySourceId = new Map<string, string>();
  for (const row of activeRows) {
    const resolved = await resolveSourceSha256(db, blobStorage, projectId, row, 'read');
    if (resolved) shaBySourceId.set(row.id, resolved);
  }

  const bySha = new Map<string, typeof activeRows>();
  const legacyNoHash: typeof activeRows = [];
  for (const row of activeRows) {
    const sha = shaBySourceId.get(row.id);
    if (sha) {
      const list = bySha.get(sha);
      if (list) list.push(row);
      else bySha.set(sha, [row]);
    } else {
      legacyNoHash.push(row);
    }
  }

  const toEntry = (row: typeof activeRows[number]) => ({
    id: row.id,
    title: row.title,
    filename: row.filename,
    modality: row.modality,
    sliceCount: sliceCounts.get(row.id) ?? 0,
    createdAt: row.createdAt.toISOString(),
  });

  const duplicateGroups: DuplicateSourceGroup[] = [];
  for (const [sha256, members] of bySha.entries()) {
    if (members.length < 2) continue;
    duplicateGroups.push({
      matchKind: 'content_sha256',
      sha256,
      suspected: false,
      count: members.length,
      sources: members.map(toEntry),
    });
  }

  const suspectedGroups = await buildSuspectedLegacyGroups(db, projectId, legacyNoHash, sliceCounts);
  duplicateGroups.push(...suspectedGroups);

  const duplicateSourceCount = duplicateGroups.reduce((acc, g) => acc + (g.count - 1), 0);
  return {
    duplicateGroups,
    totalActiveSources: activeRows.length,
    duplicateSourceCount,
  };
}

export async function softDeleteSourceInDb(
  db: AppDatabase,
  projectId: string,
  sourceId: string,
): Promise<SoftDeleteSourceResult> {
  await assertProjectExists(db, projectId);
  const beforeWs = await hydrateWorkspaceState(db, projectId);
  const beforeNodeIds = new Set((beforeWs.canonicalNodes ?? []).map((n) => n.id));
  const beforeEdgeIds = new Set(beforeWs.relations.map((r) => r.id));

  let title = '';
  let sliceCount = 0;
  let deletedAtIso = '';

  await db.transaction(async (tx) => {
    await lockProjectCuration(tx, projectId);
    const project = await assertProjectExists(tx, projectId);
    const [target] = await tx
      .select()
      .from(schema.sources)
      .where(and(
        eq(schema.sources.projectId, projectId),
        eq(schema.sources.id, sourceId),
        eq(schema.sources.isStagedPreset, false),
        isNull(schema.sources.deletedAt),
      ))
      .limit(1);
    if (!target) throw new SourceNotFoundError(projectId, sourceId);

    const sliceRows = await tx
      .select({ id: schema.dataSlices.id })
      .from(schema.dataSlices)
      .where(and(
        eq(schema.dataSlices.projectId, projectId),
        eq(schema.dataSlices.sourceId, sourceId),
        eq(schema.dataSlices.isStagedPreset, false),
      ));
    sliceCount = sliceRows.length;
    title = target.title;

    const now = new Date();
    deletedAtIso = now.toISOString();
    await tx
      .update(schema.sources)
      .set({ deletedAt: now, updatedAt: now })
      .where(and(eq(schema.sources.projectId, projectId), eq(schema.sources.id, sourceId)));

    const nextUi = resetUiRefsForDeletedSources(
      project.uiStateJson,
      new Set([sourceId]),
      new Set(sliceRows.map((s) => s.id)),
    );
    await tx
      .update(schema.projects)
      .set({ uiStateJson: nextUi, updatedAt: now })
      .where(eq(schema.projects.id, projectId));
  });

  const workspace = await hydrateWorkspaceState(db, projectId);
  const afterNodeIds = new Set((workspace.canonicalNodes ?? []).map((n) => n.id));
  const afterEdgeIds = new Set(workspace.relations.map((r) => r.id));
  let orphanNodeCount = 0;
  for (const id of beforeNodeIds) if (!afterNodeIds.has(id)) orphanNodeCount += 1;
  let orphanEdgeCount = 0;
  for (const id of beforeEdgeIds) if (!afterEdgeIds.has(id)) orphanEdgeCount += 1;

  return {
    sourceId,
    title,
    sliceCount,
    orphanNodeCount,
    orphanEdgeCount,
    deletedAt: deletedAtIso,
    workspace,
  };
}

export function matchSourcesByTargetCandidates<T extends { id: string; title: string }>(
  sources: ReadonlyArray<T>,
  candidates: ReadonlyArray<{ targetMode: 'id' | 'title'; targetValue: string }>,
): T[] {
  if (!candidates || candidates.length === 0 || sources.length === 0) return [];
  const matchedIds = new Set<string>();
  for (const cand of candidates) {
    const val = cand.targetValue.trim().toLowerCase();
    if (!val) continue;
    for (const row of sources) {
      if (matchedIds.has(row.id)) continue;
      if (cand.targetMode === 'id') {
        if (row.id.trim().toLowerCase() === val) {
          matchedIds.add(row.id);
        }
      } else if (row.title.trim().toLowerCase() === val) {
        matchedIds.add(row.id);
      }
    }
  }
  return sources.filter((row) => matchedIds.has(row.id));
}

export async function restoreSourceInDb(
  db: AppDatabase,
  projectId: string,
  sourceId?: string | null,
  opts?: {
    query?: string | null;
    targetMode?: 'id' | 'title' | null;
    targetCandidates?: ReadonlyArray<{ targetMode: 'id' | 'title'; targetValue: string }> | null;
    expectedDeletedAt?: string | null;
  },
): Promise<RestoreSourceResult> {
  await assertProjectExists(db, projectId);

  const explicitId = typeof sourceId === 'string' && sourceId.trim().length > 0 ? sourceId.trim() : null;
  const rawQuery = typeof opts?.query === 'string' && opts.query.trim().length > 0 ? opts.query.trim() : null;
  const targetCandidates =
    opts?.targetCandidates && opts.targetCandidates.length > 0 ? opts.targetCandidates : null;
  const expectedDeletedAt =
    typeof opts?.expectedDeletedAt === 'string' && opts.expectedDeletedAt.trim().length > 0
      ? opts.expectedDeletedAt.trim()
      : null;
  const mode = opts?.targetMode ?? (explicitId ? 'id' : rawQuery ? 'title' : null);

  const result = await db.transaction(async (tx) => {
    await lockProjectCuration(tx, projectId);
    await assertProjectExists(tx, projectId);

    let target: typeof schema.sources.$inferSelect | undefined;
    if (targetCandidates) {
      const trashed = await tx
        .select()
        .from(schema.sources)
        .where(and(
          eq(schema.sources.projectId, projectId),
          eq(schema.sources.isStagedPreset, false),
          isNotNull(schema.sources.deletedAt),
        ))
        .orderBy(desc(schema.sources.deletedAt), desc(schema.sources.id));
      const matches = matchSourcesByTargetCandidates(trashed, targetCandidates);
      const fallbackLabel = rawQuery ?? explicitId ?? targetCandidates[0]!.targetValue;

      if (matches.length === 0) {
        throw new SourceNotFoundError(projectId, fallbackLabel);
      }
      if (matches.length > 1) {
        throw new SourceRestoreAmbiguousError(
          fallbackLabel,
          matches.map((r) => ({
            id: r.id,
            title: r.title,
            filename: r.filename,
            deletedAt: (r.deletedAt ?? r.updatedAt).toISOString(),
          })),
        );
      }
      target = matches[0]!;
    } else if (mode === 'id') {
      if (!explicitId) throw new SourceNotFoundError(projectId, '');
      // Exact ID match ONLY — never title, never latest fallback.
      [target] = await tx
        .select()
        .from(schema.sources)
        .where(and(
          eq(schema.sources.projectId, projectId),
          eq(schema.sources.id, explicitId),
          eq(schema.sources.isStagedPreset, false),
        ))
        .limit(1);
      if (!target) throw new SourceNotFoundError(projectId, explicitId);
      if (target.deletedAt === null) throw new SourceNotTrashedError(explicitId, target.title);
    } else if (mode === 'title') {
      if (!rawQuery) throw new SourceNotFoundError(projectId, '');
      // Exact full title match ONLY on trashed rows — no ID, filename, stem, or substring matching.
      const trashed = await tx
        .select()
        .from(schema.sources)
        .where(and(
          eq(schema.sources.projectId, projectId),
          eq(schema.sources.isStagedPreset, false),
          isNotNull(schema.sources.deletedAt),
        ))
        .orderBy(desc(schema.sources.deletedAt), desc(schema.sources.id));
      const q = rawQuery.toLowerCase();
      const matches = trashed.filter((r) => r.title.trim().toLowerCase() === q);

      if (matches.length === 0) {
        throw new SourceNotFoundError(projectId, rawQuery);
      }
      if (matches.length > 1) {
        throw new SourceRestoreAmbiguousError(
          rawQuery,
          matches.map((r) => ({
            id: r.id,
            title: r.title,
            filename: r.filename,
            deletedAt: (r.deletedAt ?? r.updatedAt).toISOString(),
          })),
        );
      }
      target = matches[0]!;
    } else {
      [target] = await tx
        .select()
        .from(schema.sources)
        .where(and(
          eq(schema.sources.projectId, projectId),
          eq(schema.sources.isStagedPreset, false),
          isNotNull(schema.sources.deletedAt),
        ))
        .orderBy(desc(schema.sources.deletedAt), desc(schema.sources.id))
        .limit(1);
      if (!target) throw new TrashEmptyError(projectId);
    }

    if (expectedDeletedAt) {
      const actualIso = (target.deletedAt ?? target.updatedAt).toISOString();
      const expectedMs = Date.parse(expectedDeletedAt);
      const actualMs = Date.parse(actualIso);
      const matchesBatch =
        Number.isFinite(expectedMs) && Number.isFinite(actualMs)
          ? actualMs === expectedMs
          : actualIso === expectedDeletedAt;
      if (!matchesBatch) {
        throw new SourceRestoreBatchMismatchError(target.id);
      }
    }

    const beforeWs = await hydrateWorkspaceState(tx, projectId);
    const beforeNodeIds = new Set((beforeWs.canonicalNodes ?? []).map((n) => n.id));
    const beforeEdgeIds = new Set(beforeWs.relations.map((r) => r.id));

    const now = new Date();
    await tx
      .update(schema.sources)
      .set({ deletedAt: null, updatedAt: now })
      .where(and(eq(schema.sources.projectId, projectId), eq(schema.sources.id, target.id)));
    await tx
      .update(schema.projects)
      .set({ updatedAt: now })
      .where(eq(schema.projects.id, projectId));

    const sliceCounts = await countSlicesBySourceIds(tx, projectId, [target.id]);
    const workspace = await hydrateWorkspaceState(tx, projectId);
    let restoredNodeCount = 0;
    for (const n of workspace.canonicalNodes ?? []) if (!beforeNodeIds.has(n.id)) restoredNodeCount += 1;
    let restoredEdgeCount = 0;
    for (const r of workspace.relations) if (!beforeEdgeIds.has(r.id)) restoredEdgeCount += 1;

    return {
      sourceId: target.id,
      title: target.title,
      sliceCount: sliceCounts.get(target.id) ?? 0,
      restoredNodeCount,
      restoredEdgeCount,
      workspace,
    };
  });

  return result;
}

export async function listTrashedSourcesInDb(
  db: AppDatabase,
  projectId: string,
): Promise<TrashedSourceItem[]> {
  await assertProjectExists(db, projectId);
  const rows = await db
    .select()
    .from(schema.sources)
    .where(and(
      eq(schema.sources.projectId, projectId),
      eq(schema.sources.isStagedPreset, false),
      isNotNull(schema.sources.deletedAt),
    ))
    .orderBy(desc(schema.sources.deletedAt), desc(schema.sources.id));

  const sliceCounts = await countSlicesBySourceIds(db, projectId, rows.map((r) => r.id));
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    filename: row.filename,
    modality: row.modality,
    deletedAt: (row.deletedAt ?? row.updatedAt).toISOString(),
    sliceCount: sliceCounts.get(row.id) ?? 0,
    sizeBytes: row.sizeBytes ?? null,
    meta: row.meta ?? '',
    summary: row.summary ?? '',
  }));
}

async function deleteSourceAndOrphansInTx(
  tx: DbOrTx,
  projectId: string,
  target: typeof schema.sources.$inferSelect,
  projectUi: schema.ProjectUiStateJson | null | undefined,
  now: Date,
): Promise<{
  sliceCount: number;
  nextUi: schema.ProjectUiStateJson;
}> {
  const sourceId = target.id;
  const [mentionNodeRows, tsRows, arrayTripleRows, sliceRows] = await Promise.all([
    tx
      .selectDistinct({ canonicalNodeId: schema.entityMentions.canonicalNodeId })
      .from(schema.entityMentions)
      .where(and(eq(schema.entityMentions.projectId, projectId), eq(schema.entityMentions.sourceId, sourceId))),
    tx
      .selectDistinct({ tripleId: schema.tripleSlices.tripleId })
      .from(schema.tripleSlices)
      .where(and(eq(schema.tripleSlices.projectId, projectId), eq(schema.tripleSlices.sourceId, sourceId))),
    tx
      .select({ id: schema.relationTriples.id })
      .from(schema.relationTriples)
      .where(and(
        eq(schema.relationTriples.projectId, projectId),
        sql`${sourceId} = ANY(${schema.relationTriples.sourceIds})`,
      )),
    tx
      .select({ id: schema.dataSlices.id, isStagedPreset: schema.dataSlices.isStagedPreset })
      .from(schema.dataSlices)
      .where(and(eq(schema.dataSlices.projectId, projectId), eq(schema.dataSlices.sourceId, sourceId))),
  ]);

  const candidateNodeIds = Array.from(new Set(mentionNodeRows.map((r) => r.canonicalNodeId)));
  const candidateTripleIds = Array.from(new Set([
    ...tsRows.map((r) => r.tripleId),
    ...arrayTripleRows.map((r) => r.id),
  ]));
  const sliceCount = sliceRows.filter((s) => !s.isStagedPreset).length;
  const nextUi = resetUiRefsForDeletedSources(
    projectUi,
    new Set([sourceId]),
    new Set(sliceRows.map((s) => s.id)),
  );

  // 0. Advance monotonic SRC-* sequence floor before removing row so legacy/seeded IDs can never be reused.
  const srcNumMatch = /^SRC-(\d+)$/i.exec(sourceId);
  if (srcNumMatch?.[1]) {
    const deletedNum = Number.parseInt(srcNumMatch[1], 10);
    if (Number.isFinite(deletedNum) && deletedNum >= 1) {
      await tx.execute(sql`CREATE SEQUENCE IF NOT EXISTS fieldnotes_source_id_seq START WITH 1`);
      const seqRes = await tx.execute(sql`SELECT last_value, is_called FROM fieldnotes_source_id_seq`);
      const row = (seqRes.rows as Array<{ last_value?: string | number; is_called?: boolean }> | undefined)?.[0];
      const currentVal = row?.is_called ? Number(row.last_value ?? 0) : 0;
      if (!Number.isFinite(currentVal) || currentVal < deletedNum) {
        await tx.execute(sql`SELECT setval('fieldnotes_source_id_seq', ${deletedNum}, true)`);
      }
    }
  }

  // 1. Physically delete ONLY this source (cascades ONLY this source's anchors/slices/mentions/triple_slices).
  //    Trashed co-corroborating sources (e.g. source B in trash) keep their mentions & triple_slices intact.
  await tx
    .delete(schema.sources)
    .where(and(eq(schema.sources.projectId, projectId), eq(schema.sources.id, sourceId)));

  // 2. Strip sourceId from relation_triples.source_ids (no FK constraint on TEXT[]).
  await tx
    .update(schema.relationTriples)
    .set({
      sourceIds: sql`array_remove(${schema.relationTriples.sourceIds}, ${sourceId})`,
      updatedAt: now,
    })
    .where(and(
      eq(schema.relationTriples.projectId, projectId),
      sql`${sourceId} = ANY(${schema.relationTriples.sourceIds})`,
    ));

  // 3. Delete candidate triples ONLY if ZERO triple_slices remain anywhere (active + trashed)
  //    AND source_ids is now empty.
  if (candidateTripleIds.length > 0) {
    const remainingTsRows = await tx
      .selectDistinct({ tripleId: schema.tripleSlices.tripleId })
      .from(schema.tripleSlices)
      .where(and(
        eq(schema.tripleSlices.projectId, projectId),
        inArray(schema.tripleSlices.tripleId, candidateTripleIds),
      ));
    const triplesWithSlices = new Set(remainingTsRows.map((r) => r.tripleId));

    const survivingTripleRows = await tx
      .select({ id: schema.relationTriples.id, sourceIds: schema.relationTriples.sourceIds })
      .from(schema.relationTriples)
      .where(and(
        eq(schema.relationTriples.projectId, projectId),
        inArray(schema.relationTriples.id, candidateTripleIds),
      ));

    const orphanTripleIds = survivingTripleRows
      .filter((t) => !triplesWithSlices.has(t.id) && (t.sourceIds?.length ?? 0) === 0)
      .map((t) => t.id);

    if (orphanTripleIds.length > 0) {
      await tx
        .delete(schema.relationTriples)
        .where(and(
          eq(schema.relationTriples.projectId, projectId),
          inArray(schema.relationTriples.id, orphanTripleIds),
        ));
    }
  }

  // 4. Delete candidate canonical_nodes ONLY if ZERO entity_mentions remain anywhere (active + trashed),
  //    NO surviving node has merged_into_id pointing to it, AND NO surviving triple references it.
  if (candidateNodeIds.length > 0) {
    const [remainingMentions, mergedChildren, incidentTriples] = await Promise.all([
      tx
        .selectDistinct({ canonicalNodeId: schema.entityMentions.canonicalNodeId })
        .from(schema.entityMentions)
        .where(and(
          eq(schema.entityMentions.projectId, projectId),
          inArray(schema.entityMentions.canonicalNodeId, candidateNodeIds),
        )),
      tx
        .selectDistinct({ mergedIntoId: schema.canonicalNodes.mergedIntoId })
        .from(schema.canonicalNodes)
        .where(and(
          eq(schema.canonicalNodes.projectId, projectId),
          isNotNull(schema.canonicalNodes.mergedIntoId),
          inArray(schema.canonicalNodes.mergedIntoId, candidateNodeIds),
        )),
      tx
        .select({ fromNodeId: schema.relationTriples.fromNodeId, toNodeId: schema.relationTriples.toNodeId })
        .from(schema.relationTriples)
        .where(eq(schema.relationTriples.projectId, projectId)),
    ]);

    const protectedNodeIds = new Set<string>();
    for (const r of remainingMentions) protectedNodeIds.add(r.canonicalNodeId);
    for (const r of mergedChildren) if (r.mergedIntoId) protectedNodeIds.add(r.mergedIntoId);
    for (const r of incidentTriples) {
      protectedNodeIds.add(r.fromNodeId);
      protectedNodeIds.add(r.toNodeId);
    }

    const orphanNodeIds = candidateNodeIds.filter((id) => !protectedNodeIds.has(id));
    if (orphanNodeIds.length > 0) {
      await tx
        .delete(schema.canonicalNodes)
        .where(and(
          eq(schema.canonicalNodes.projectId, projectId),
          inArray(schema.canonicalNodes.id, orphanNodeIds),
        ));
    }
  }

  return { sliceCount, nextUi };
}

async function reclaimBlobIfUnreferenced(
  db: AppDatabase,
  blobStorage: BlobStorageAdapter,
  projectId: string,
  sourceId: string,
  blobKey: string | null,
  onBlobEvict?: (projectId: string, sourceId: string, blobKey: string | null) => void,
): Promise<boolean> {
  onBlobEvict?.(projectId, sourceId, blobKey);
  const cleanKey = (blobKey ?? '').trim();
  if (!cleanKey) return false;
  if (await isBlobReferencedAnywhere(db, cleanKey)) return false;
  if (!blobStorage.deleteBlob) return false;
  await blobStorage.deleteBlob(projectId, cleanKey);
  return true;
}

export async function permanentlyDeleteSourceInDb(
  db: AppDatabase,
  blobStorage: BlobStorageAdapter,
  projectId: string,
  sourceId: string,
  opts?: { onBlobEvict?: (projectId: string, sourceId: string, blobKey: string | null) => void },
): Promise<PermanentDeleteSourceResult> {
  await assertProjectExists(db, projectId);

  const txResult = await db.transaction(async (tx) => {
    await lockProjectCuration(tx, projectId);
    const project = await assertProjectExists(tx, projectId);
    const [target] = await tx
      .select()
      .from(schema.sources)
      .where(and(
        eq(schema.sources.projectId, projectId),
        eq(schema.sources.id, sourceId),
        eq(schema.sources.isStagedPreset, false),
      ))
      .limit(1);
    if (!target) throw new SourceNotFoundError(projectId, sourceId);

    const wasActive = target.deletedAt === null;
    const beforeWs = wasActive ? await hydrateWorkspaceState(tx, projectId) : null;
    const beforeNodeIds = beforeWs ? new Set((beforeWs.canonicalNodes ?? []).map((n) => n.id)) : null;
    const beforeEdgeIds = beforeWs ? new Set(beforeWs.relations.map((r) => r.id)) : null;

    const now = new Date();
    const { sliceCount, nextUi } = await deleteSourceAndOrphansInTx(tx, projectId, target, project.uiStateJson, now);
    await tx
      .update(schema.projects)
      .set({ uiStateJson: nextUi, updatedAt: now })
      .where(eq(schema.projects.id, projectId));

    const workspace = await hydrateWorkspaceState(tx, projectId);
    let orphanNodeCount = 0;
    let orphanEdgeCount = 0;
    if (beforeNodeIds && beforeEdgeIds) {
      const afterNodeIds = new Set((workspace.canonicalNodes ?? []).map((n) => n.id));
      const afterEdgeIds = new Set(workspace.relations.map((r) => r.id));
      for (const id of beforeNodeIds) if (!afterNodeIds.has(id)) orphanNodeCount += 1;
      for (const id of beforeEdgeIds) if (!afterEdgeIds.has(id)) orphanEdgeCount += 1;
    }

    return {
      title: target.title,
      blobKey: target.blobKey ?? null,
      sliceCount,
      orphanNodeCount,
      orphanEdgeCount,
      workspace,
    };
  });

  const blobReclaimed = await reclaimBlobIfUnreferenced(
    db,
    blobStorage,
    projectId,
    sourceId,
    txResult.blobKey,
    opts?.onBlobEvict,
  );

  return {
    sourceId,
    title: txResult.title,
    sliceCount: txResult.sliceCount,
    orphanNodeCount: txResult.orphanNodeCount,
    orphanEdgeCount: txResult.orphanEdgeCount,
    blobReclaimed,
    evictedBlobKey: txResult.blobKey,
    workspace: txResult.workspace,
  };
}

export async function emptyTrashInDb(
  db: AppDatabase,
  blobStorage: BlobStorageAdapter,
  projectId: string,
  opts?: { onBlobEvict?: (projectId: string, sourceId: string, blobKey: string | null) => void },
): Promise<EmptyTrashResult> {
  await assertProjectExists(db, projectId);

  const txResult = await db.transaction(async (tx) => {
    await lockProjectCuration(tx, projectId);
    const project = await assertProjectExists(tx, projectId);
    const trashedRows = await tx
      .select()
      .from(schema.sources)
      .where(and(
        eq(schema.sources.projectId, projectId),
        eq(schema.sources.isStagedPreset, false),
        isNotNull(schema.sources.deletedAt),
      ))
      .orderBy(desc(schema.sources.deletedAt), desc(schema.sources.id));

    if (trashedRows.length === 0) {
      return {
        deletedSourceIds: [] as string[],
        evictedBlobKeys: [] as Array<{ sourceId: string; blobKey: string | null }>,
        workspace: await hydrateWorkspaceState(tx, projectId),
      };
    }

    const now = new Date();
    let currentUi: schema.ProjectUiStateJson = isPlainRecord(project.uiStateJson) ? { ...project.uiStateJson } : {};
    const evictedBlobKeys: Array<{ sourceId: string; blobKey: string | null }> = [];
    for (const row of trashedRows) {
      const { nextUi } = await deleteSourceAndOrphansInTx(tx, projectId, row, currentUi, now);
      currentUi = nextUi;
      evictedBlobKeys.push({ sourceId: row.id, blobKey: row.blobKey ?? null });
    }

    await tx
      .update(schema.projects)
      .set({ uiStateJson: currentUi, updatedAt: now })
      .where(eq(schema.projects.id, projectId));

    return {
      deletedSourceIds: trashedRows.map((r) => r.id),
      evictedBlobKeys,
      workspace: await hydrateWorkspaceState(tx, projectId),
    };
  });

  let blobsReclaimed = 0;
  const reclaimedKeys = new Set<string>();
  for (const item of txResult.evictedBlobKeys) {
    const cleanKey = (item.blobKey ?? '').trim();
    opts?.onBlobEvict?.(projectId, item.sourceId, item.blobKey);
    if (!cleanKey || reclaimedKeys.has(cleanKey)) continue;
    if (await isBlobReferencedAnywhere(db, cleanKey)) continue;
    if (!blobStorage.deleteBlob) continue;
    await blobStorage.deleteBlob(projectId, cleanKey);
    reclaimedKeys.add(cleanKey);
    blobsReclaimed += 1;
  }

  return {
    deletedCount: txResult.deletedSourceIds.length,
    deletedSourceIds: txResult.deletedSourceIds,
    blobsReclaimed,
    evictedBlobKeys: txResult.evictedBlobKeys,
    workspace: txResult.workspace,
  };
}

export async function softDeleteConfirmedDuplicateSourcesInDb(
  db: AppDatabase,
  blobStorage: BlobStorageAdapter | null,
  projectId: string,
): Promise<BatchDeleteConfirmedDuplicatesResult> {
  await assertProjectExists(db, projectId);

  // Step 1 (read-only, before DB lock): pre-read blob bytes for active sources missing contentSha256.
  // Never hash anchor/slice text; rows without contentSha256 and without blobKey stay suspected-only.
  const preActiveRows = await db
    .select({
      id: schema.sources.id,
      blobKey: schema.sources.blobKey,
      contentSha256: schema.sources.contentSha256,
    })
    .from(schema.sources)
    .where(and(
      eq(schema.sources.projectId, projectId),
      eq(schema.sources.isStagedPreset, false),
      isNull(schema.sources.deletedAt),
    ))
    .orderBy(asc(schema.sources.createdAt), asc(schema.sources.id));

  const blobShaByKey = new Map<string, string>();
  if (blobStorage) {
    for (const row of preActiveRows) {
      if (row.contentSha256 || !row.blobKey) continue;
      const cacheKey = `${row.id}::${row.blobKey}`;
      try {
        const { buffer } = await blobStorage.readBlobBuffer(projectId, row.blobKey);
        blobShaByKey.set(cacheKey, computeBufferSha256(buffer));
      } catch {
        // Leave unresolved; never fabricate SHA from anchor text.
      }
    }
  }

  // Step 2: Atomic lock-verified re-check & soft-delete of confirmed SHA-256 duplicates only.
  return db.transaction(async (tx) => {
    await lockProjectCuration(tx, projectId);
    await tx.execute(sql`LOCK TABLE sources IN SHARE ROW EXCLUSIVE MODE`);
    const project = await assertProjectExists(tx, projectId);

    const activeRows = await tx
      .select({
        id: schema.sources.id,
        title: schema.sources.title,
        filename: schema.sources.filename,
        modality: schema.sources.modality,
        blobKey: schema.sources.blobKey,
        contentSha256: schema.sources.contentSha256,
        createdAt: schema.sources.createdAt,
      })
      .from(schema.sources)
      .where(and(
        eq(schema.sources.projectId, projectId),
        eq(schema.sources.isStagedPreset, false),
        isNull(schema.sources.deletedAt),
      ))
      .orderBy(asc(schema.sources.createdAt), asc(schema.sources.id));

    if (activeRows.length === 0) {
      return {
        deleted: [],
        suspectedGroups: [],
        totalActiveSources: 0,
        workspace: await hydrateWorkspaceState(tx, projectId),
      };
    }

    const bySha = new Map<string, typeof activeRows>();
    const noReliableShaRows: typeof activeRows = [];

    for (const row of activeRows) {
      let sha: string | null = row.contentSha256?.trim().toLowerCase() || null;
      if (!sha && row.blobKey && blobStorage) {
        const cacheKey = `${row.id}::${row.blobKey}`;
        sha = blobShaByKey.get(cacheKey) ?? null;
        if (!sha) {
          try {
            const { buffer } = await blobStorage.readBlobBuffer(projectId, row.blobKey);
            sha = computeBufferSha256(buffer);
            blobShaByKey.set(cacheKey, sha);
          } catch {
            sha = null;
          }
        }
      }

      if (sha) {
        const list = bySha.get(sha);
        if (list) list.push(row);
        else bySha.set(sha, [row]);
      } else {
        noReliableShaRows.push(row);
      }
    }

    const toDelete: Array<{ dup: (typeof activeRows)[number]; keeper: (typeof activeRows)[number] }> = [];
    for (const members of bySha.values()) {
      if (members.length < 2) continue;
      const keeper = members[0]!;
      for (const dup of members.slice(1)) {
        toDelete.push({ dup, keeper });
      }
    }

    const sliceCounts = await countSlicesBySourceIds(tx, projectId, activeRows.map((r) => r.id));
    const suspectedGroups = await buildSuspectedLegacyGroups(tx, projectId, noReliableShaRows, sliceCounts);

    if (toDelete.length === 0) {
      return {
        deleted: [],
        suspectedGroups,
        totalActiveSources: activeRows.length,
        workspace: await hydrateWorkspaceState(tx, projectId),
      };
    }

    const beforeWs = await hydrateWorkspaceState(tx, projectId);
    let prevNodeIds = new Set((beforeWs.canonicalNodes ?? []).map((n) => n.id));
    let prevEdgeIds = new Set(beforeWs.relations.map((r) => r.id));

    let currentUi: schema.ProjectUiStateJson = isPlainRecord(project.uiStateJson) ? { ...project.uiStateJson } : {};
    const deleted: ConfirmedDuplicateDeleteEntry[] = [];
    let lastTimestampMs = 0;
    let lastNow = new Date();

    for (const { dup, keeper } of toDelete) {
      const now = new Date();
      if (now.getTime() <= lastTimestampMs) now.setTime(lastTimestampMs + 1);
      lastTimestampMs = now.getTime();
      lastNow = now;
      const deletedAtIso = now.toISOString();

      const sliceRows = await tx
        .select({ id: schema.dataSlices.id })
        .from(schema.dataSlices)
        .where(and(
          eq(schema.dataSlices.projectId, projectId),
          eq(schema.dataSlices.sourceId, dup.id),
          eq(schema.dataSlices.isStagedPreset, false),
        ));

      await tx
        .update(schema.sources)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(eq(schema.sources.projectId, projectId), eq(schema.sources.id, dup.id)));

      currentUi = resetUiRefsForDeletedSources(
        currentUi,
        new Set([dup.id]),
        new Set(sliceRows.map((s) => s.id)),
      );

      const stepWs = await hydrateWorkspaceState(tx, projectId);
      const stepNodeIds = new Set((stepWs.canonicalNodes ?? []).map((n) => n.id));
      const stepEdgeIds = new Set(stepWs.relations.map((r) => r.id));
      let orphanNodeCount = 0;
      for (const id of prevNodeIds) if (!stepNodeIds.has(id)) orphanNodeCount += 1;
      let orphanEdgeCount = 0;
      for (const id of prevEdgeIds) if (!stepEdgeIds.has(id)) orphanEdgeCount += 1;
      prevNodeIds = stepNodeIds;
      prevEdgeIds = stepEdgeIds;

      deleted.push({
        sourceId: dup.id,
        title: dup.title,
        keptSourceId: keeper.id,
        keptTitle: keeper.title,
        sliceCount: sliceRows.length,
        orphanNodeCount,
        orphanEdgeCount,
        deletedAt: deletedAtIso,
      });
    }

    await tx
      .update(schema.projects)
      .set({ uiStateJson: currentUi, updatedAt: lastNow })
      .where(eq(schema.projects.id, projectId));

    const workspace = await hydrateWorkspaceState(tx, projectId);
    return {
      deleted,
      suspectedGroups,
      totalActiveSources: activeRows.length - deleted.length,
      workspace,
    };
  });
}

export type SourceLookupModality = SourceModality;

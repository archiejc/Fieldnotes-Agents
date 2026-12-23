import path from 'node:path';
import type {
  OntologyEntityType,
  OntologyLensConfig,
  OntologyRelationType,
  ProjectExportBundle,
  ProjectThemeItem,
  SourceModality,
  UserGraphOverrideKind,
} from '../../src/domain/apiTypes';
import type { ArtifactKind, OntologyLensId, SliceFocusThemeId } from '../../src/domain/data';
import type { ProjectUiStateJson } from './schema';

type BSource = ProjectExportBundle['sources'][number];
type BAnchor = ProjectExportBundle['sourceAnchors'][number];
type BSlice = ProjectExportBundle['slices'][number];
type BMembership = ProjectExportBundle['ontologyPool']['memberships'][number];
type BNode = ProjectExportBundle['knowledgeGraph']['canonicalNodes'][number];
type BMention = ProjectExportBundle['knowledgeGraph']['mentions'][number];
type BRelation = ProjectExportBundle['knowledgeGraph']['relations'][number];
type BTripleSlice = ProjectExportBundle['knowledgeGraph']['tripleSlices'][number];
type BOverride = ProjectExportBundle['knowledgeGraph']['overrides'][number];
type BArtifact = ProjectExportBundle['artifacts'][number];
type BMessage = ProjectExportBundle['agentMessages'][number];

const castObj = <T>(val: Record<string, unknown>): T => val as unknown as T;

export class ProjectNotFoundError extends Error {
  public readonly statusCode = 404;
  public readonly code = 'PROJECT_NOT_FOUND';
  constructor(projectId: string) {
    super(`Project "${projectId}" not found.`);
    this.name = 'ProjectNotFoundError';
  }
}

export class LensNotFoundError extends Error {
  public readonly statusCode = 404;
  public readonly code = 'LENS_NOT_FOUND';
  constructor(projectId: string, lensId: string) {
    super(`Ontology lens "${lensId}" not found in project "${projectId}".`);
    this.name = 'LensNotFoundError';
  }
}

export class ProjectBundleValidationError extends Error {
  public readonly statusCode = 400;
  public readonly code = 'BAD_REQUEST';
  public readonly fieldPath?: string;
  constructor(message: string, fieldPath?: string) {
    super(message);
    this.name = 'ProjectBundleValidationError';
    if (fieldPath !== undefined) this.fieldPath = fieldPath;
  }
}

export const VALID_BUNDLE_MODALITIES: ReadonlySet<string> = new Set(['document', 'audio', 'image', 'video']);
export const VALID_ENTITY_COLOR_KEYS: ReadonlySet<string> = new Set(['teal', 'lapis', 'amber', 'crimson', 'forest', 'plum']);
export const VALID_ARTIFACT_KINDS: ReadonlySet<string> = new Set(['framework', 'design', 'contradictions', 'timeline', 'custom']);
export const VALID_ANCHOR_KINDS: ReadonlySet<string> = new Set([
  'paragraph', 'heading', 'table', 'formula', 'footnote', 'figure',
  'speaker_turn', 'audio_segment', 'audio_event', 'image_region', 'video_keyframe', 'raw_text',
]);
export const VALID_VERIFICATION_STATUSES: ReadonlySet<string> = new Set(['verified', 'suggested', 'rejected']);
export const VALID_TRUST_TIERS: ReadonlySet<string> = new Set(['routine', 'high_stakes']);
export const VALID_EDGE_NATURES: ReadonlySet<string> = new Set(['observed', 'hypothesis', 'tension']);
export const VALID_OVERRIDE_KINDS: ReadonlySet<string> = new Set([
  'merge_node', 'rename_node', 'retype_node', 'delete_node', 'delete_edge', 'set_edge_nature', 'add_edge',
]);
export const VALID_SOURCES_SUBPAGES: ReadonlySet<string> = new Set(['curation', 'document', 'audio', 'image', 'video']);
const TEXT_UPLOAD_MIMES: ReadonlySet<string> = new Set([
  'text/plain', 'text/markdown', 'text/x-markdown', 'application/markdown', 'text/csv', 'text/tab-separated-values',
]);
const STALE_PROJECT_MEDIA_URL_RE = /^\/?api\/projects\/[^/]+\/(?:blobs|sources)\//i;

export const isPresetOntologyLensId = (id: string | null | undefined): id is OntologyLensId =>
  id === 'balanced' || id === 'safety' || id === 'audit';
export const isPresetSliceFocusThemeId = (id: string | null | undefined): id is SliceFocusThemeId =>
  id === 'all' || id === 'contradiction' || id === 'mobility' || id === 'hardware';
export const isLegacyArtifactKind = (kind: string | null | undefined): kind is ArtifactKind =>
  kind === 'framework' || kind === 'design' || kind === 'contradictions' || kind === 'custom';
export const isPlainRecord = (val: unknown): val is Record<string, unknown> =>
  typeof val === 'object' && val !== null && !Array.isArray(val);
export const isStaleProjectMediaUrl = (val: unknown): boolean =>
  typeof val === 'string' && STALE_PROJECT_MEDIA_URL_RE.test(val.trim());
export const coerceDate = (val: Date | string | null | undefined): Date =>
  val instanceof Date ? val : typeof val === 'string' && val ? new Date(val) : new Date(0);

export function parseJsonValue<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val) as T;
    } catch {
      return fallback;
    }
  }
  return val as T;
}

export function defaultProjectUiState(overrides: Partial<ProjectUiStateJson> = {}): ProjectUiStateJson {
  return {
    sourcesSubPage: 'curation', highlightedSliceId: null, sourceFilterId: null,
    curateModalityFilter: null, curateContentCategoryFilter: null, curateSignalFilterId: null,
    activeSliceTheme: 'all', activeThemeSlug: 'all', sourcesSidebarCollapsed: false,
    selectedGraphItemId: null, graphCanvasFilter: null, includeSuggestedInGraph: true,
    activeArtifactKind: 'framework', customSynthesisPrompt: '', dismissedNudgeIds: [],
    agentDrawerOpen: false, addSourceModalOpen: false, notice: '', seq: 1,
    ...overrides,
  };
}

function fail(message: string, fieldPath?: string): never {
  throw new ProjectBundleValidationError(message, fieldPath);
}
function reqStr(val: unknown, fieldPath: string): string {
  if (typeof val !== 'string' || !val.trim()) fail(`Invalid or missing "${fieldPath}" in project backup bundle.`, fieldPath);
  return val.trim();
}
function optStr(val: unknown, fieldPath: string, allowNull = true): void {
  if (val !== undefined && !(allowNull && val === null) && typeof val !== 'string') fail(`Backup bundle "${fieldPath}" must be a string.`, fieldPath);
}
function optRec(val: unknown, fieldPath: string): void {
  if (val !== undefined && val !== null && !isPlainRecord(val)) fail(`Backup bundle "${fieldPath}" must be an object.`, fieldPath);
}
function reqFin(val: unknown, fieldPath: string): void {
  if (typeof val !== 'number' || !Number.isFinite(val)) fail(`Backup bundle "${fieldPath}" must be a finite number.`, fieldPath);
}
function reqArr(val: unknown, fieldPath: string, optional = false): unknown[] {
  if (optional && val === undefined) return [];
  if (!Array.isArray(val)) fail(`Backup bundle "${fieldPath}" must be an array.`, fieldPath);
  return val;
}
function reqObj(val: unknown, fieldPath: string): Record<string, unknown> {
  if (!isPlainRecord(val)) fail(`Backup bundle "${fieldPath}" must be an object.`, fieldPath);
  return val;
}
const reqStrArr = (val: unknown, fieldPath: string): string[] => {
  const arr = reqArr(val, fieldPath);
  arr.forEach((v, j) => {
    if (typeof v !== 'string') fail(`Backup bundle "${fieldPath}[${j}]" must be a string.`, `${fieldPath}[${j}]`);
  });
  return arr as string[];
};
const reqRecArr = (val: unknown, fieldPath: string): Record<string, unknown>[] =>
  reqArr(val, fieldPath).map((v, j) => reqObj(v, `${fieldPath}[${j}]`));
const optPair = (val: unknown, fieldPath: string): void => {
  if (val === undefined || val === null) return;
  const ok = Array.isArray(val) && val.length === 2
    && typeof val[0] === 'number' && Number.isFinite(val[0])
    && typeof val[1] === 'number' && Number.isFinite(val[1]);
  if (!ok) fail(`Backup bundle "${fieldPath}" must be a 2-number array.`, fieldPath);
};
const reqFk = (val: unknown, fieldPath: string, set: ReadonlySet<string>, label: string, entity: string): string => {
  const id = reqStr(val, fieldPath);
  if (!set.has(id)) fail(`${label} references unknown ${entity} "${id}".`, fieldPath);
  return id;
};
const reqUniqueKey = (set: Set<string>, key: string, msg: string, pathStr: string): void => {
  if (set.has(key)) fail(msg, pathStr);
  set.add(key);
};
const optTrimFields = (obj: Record<string, unknown>, keys: readonly string[]) => {
  const out: Record<string, string> = {};
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) out[k] = v.trim();
  }
  return out;
};
function validateList<T>(
  raw: unknown,
  pathName: string,
  dupLabel: string,
  optional: boolean,
  idSet: Set<string>,
  mapItem: (obj: Record<string, unknown>, id: string, bp: string, idx: number) => T,
): T[] {
  return reqArr(raw, pathName, optional).map((item, i) => {
    const bp = `${pathName}[${i}]`;
    const obj = reqObj(item, bp);
    const id = reqStr(obj.id, `${bp}.id`);
    reqUniqueKey(idSet, id, `Duplicate ${dupLabel} id "${id}" in backup bundle.`, `${bp}.id`);
    return mapItem(obj, id, bp, i);
  });
}

export function resolveBundleMembershipLenses(
  lenses: ReadonlyArray<{ id: string; slug: string; entityTypes?: Array<{ id: string }>; relationTypes?: Array<{ id: string }> }>,
  memberships: ReadonlyArray<{ lensId: string; memberKind: 'entity' | 'relation'; entityTypeId?: string | null; relationTypeId?: string | null }>,
): Map<string, string> {
  const lensSlugSet = new Set(lenses.map((l) => l.slug));
  const lensOldIdToSlug = new Map(lenses.filter((l) => l.id).map((l) => [l.id, l.slug]));
  const sortedSlugsDesc = [...lenses].sort((a, b) => b.slug.length - a.slug.length);
  const byRawLens = new Map<string, Array<(typeof memberships)[number]>>();
  for (const m of memberships) {
    const arr = byRawLens.get(m.lensId);
    if (arr) arr.push(m);
    else byRawLens.set(m.lensId, [m]);
  }
  const resolved = new Map<string, string>();
  const claimed = new Set<string>();
  for (const rawLensId of byRawLens.keys()) {
    const direct = lensOldIdToSlug.get(rawLensId) ?? (lensSlugSet.has(rawLensId) ? rawLensId : undefined);
    const slug = direct ?? sortedSlugsDesc.find((e) => rawLensId.endsWith(`-${e.slug}`))?.slug;
    if (slug) {
      resolved.set(rawLensId, slug);
      claimed.add(slug);
    }
  }
  for (const [rawLensId, group] of byRawLens.entries()) {
    if (resolved.has(rawLensId)) continue;
    const entIds = new Set(group.filter((m) => m.memberKind === 'entity' && m.entityTypeId).map((m) => m.entityTypeId!));
    const relIds = new Set(group.filter((m) => m.memberKind === 'relation' && m.relationTypeId).map((m) => m.relationTypeId!));
    let best: { slug: string; score: number } | null = null;
    for (const entry of lenses) {
      if (claimed.has(entry.slug)) continue;
      const lensEnt = new Set((entry.entityTypes ?? []).map((e) => e.id));
      const lensRel = new Set((entry.relationTypes ?? []).map((r) => r.id));
      let score = entIds.size === lensEnt.size && relIds.size === lensRel.size ? 5 : 0;
      for (const eid of entIds) score += lensEnt.has(eid) ? 2 : -1;
      for (const rid of relIds) score += lensRel.has(rid) ? 2 : -1;
      if (!best || score > best.score) best = { slug: entry.slug, score };
    }
    if (best) {
      resolved.set(rawLensId, best.slug);
      claimed.add(best.slug);
    }
  }
  return resolved;
}

export function validateAndNormalizeBundle(raw: unknown): ProjectExportBundle {
  if (!isPlainRecord(raw)) fail('Backup payload must be a JSON object matching fieldnotes-project-export-v1.');
  if (raw.formatVersion !== 'fieldnotes-project-export-v1') {
    fail('Unsupported or missing backup formatVersion. Expected "fieldnotes-project-export-v1".', 'formatVersion');
  }
  if (!isPlainRecord(raw.project)) fail('Backup bundle is missing a valid "project" object.', 'project');
  const projectTitle = reqStr(raw.project.title, 'project.title');
  optRec(raw.project.uiState, 'project.uiState');
  optStr(raw.project.activeLensId, 'project.activeLensId');

  const sourceIds = new Set<string>();
  const sources = validateList<BSource>(raw.sources, 'sources', 'source', false, sourceIds, (src, id, bp) => {
    if (typeof src.title !== 'string') fail(`Backup bundle "${bp}.title" must be a string.`, `${bp}.title`);
    if (typeof src.modality !== 'string' || !VALID_BUNDLE_MODALITIES.has(src.modality)) fail(`Backup bundle "${bp}.modality" is invalid.`, `${bp}.modality`);
    optStr(src.filename, `${bp}.filename`, false);
    const segments = src.segments === undefined ? undefined : reqRecArr(src.segments, `${bp}.segments`).map((seg, j) => {
      const sp = `${bp}.segments[${j}]`;
      for (const k of ['id', 'text', 'locator', 'speaker'] as const) optStr(seg[k], `${sp}.${k}`, false);
      for (const k of ['startTimeSec', 'endTimeSec'] as const) if (seg[k] !== undefined && seg[k] !== null) reqFin(seg[k], `${sp}.${k}`);
      return { ...castObj<NonNullable<BSource['segments']>[number]>(seg), ...optTrimFields(seg, ['id']) };
    });
    const normSub = <T>(val: unknown, sub: string): T[] | undefined =>
      val === undefined ? undefined : reqRecArr(val, `${bp}.${sub}`).map((r, j) => {
        optStr(r.id, `${bp}.${sub}[${j}].id`, false);
        return { ...castObj<T>(r), ...optTrimFields(r, ['id']) };
      });
    const regions = normSub<NonNullable<BSource['regions']>[number]>(src.regions, 'regions');
    const keyframes = normSub<NonNullable<BSource['keyframes']>[number]>(src.keyframes, 'keyframes');
    if (src.waveform !== undefined && src.waveform !== null) reqArr(src.waveform, `${bp}.waveform`).forEach((n, j) => reqFin(n, `${bp}.waveform[${j}]`));
    return {
      ...castObj<BSource>(src), id,
      ...(segments !== undefined ? { segments } : {}),
      ...(regions !== undefined ? { regions } : {}),
      ...(keyframes !== undefined ? { keyframes } : {}),
    };
  });

  const anchorIds = new Set<string>();
  const sourceAnchors = validateList<BAnchor>(raw.sourceAnchors, 'sourceAnchors', 'sourceAnchor', true, anchorIds, (anc, id, bp) => {
    const sourceId = reqFk(anc.sourceId, `${bp}.sourceId`, sourceIds, `Backup bundle "${bp}"`, 'sourceId');
    if (anc.anchorKind !== undefined && anc.anchorKind !== null && (typeof anc.anchorKind !== 'string' || !VALID_ANCHOR_KINDS.has(anc.anchorKind))) {
      fail(`Backup bundle "${bp}.anchorKind" is invalid.`, `${bp}.anchorKind`);
    }
    optStr(anc.locator, `${bp}.locator`);
    optStr(anc.rawText, `${bp}.rawText`);
    optRec(anc.bbox, `${bp}.bbox`);
    if (isPlainRecord(anc.bbox)) for (const c of ['x', 'y', 'w', 'h'] as const) if (anc.bbox[c] !== undefined) reqFin(anc.bbox[c], `${bp}.bbox.${c}`);
    optRec(anc.structuredPayload, `${bp}.structuredPayload`);
    return { ...castObj<BAnchor>(anc), id, sourceId };
  });

  const themeIds = new Set<string>();
  const themeSlugs = new Set<string>();
  const themes = validateList<ProjectThemeItem>(raw.themes, 'themes', 'theme', true, themeIds, (t, id, bp) => {
    optStr(t.slug, `${bp}.slug`);
    const slug = ((t.slug as string | null | undefined) ?? id).trim();
    if (!slug) fail(`Invalid or missing "${bp}.slug" in project backup bundle.`, `${bp}.slug`);
    reqUniqueKey(themeSlugs, slug, `Duplicate theme slug "${slug}" in backup bundle.`, `${bp}.slug`);
    return { ...castObj<ProjectThemeItem>(t), id, slug };
  });

  const sliceIds = new Set<string>();
  const slices = validateList<BSlice>(raw.slices, 'slices', 'slice', false, sliceIds, (sl, id, bp) => {
    const sourceId = reqFk(sl.sourceId, `${bp}.sourceId`, sourceIds, `Backup bundle "${bp}"`, 'sourceId');
    optStr(sl.anchorId, `${bp}.anchorId`);
    if (sl.fields !== undefined) reqRecArr(sl.fields, `${bp}.fields`);
    if (sl.signals !== undefined) reqStrArr(sl.signals, `${bp}.signals`);
    if (sl.themes !== undefined) reqStrArr(sl.themes, `${bp}.themes`);
    optPair(sl.audioRangeSec, `${bp}.audioRangeSec`);
    optPair(sl.videoRangeSec, `${bp}.videoRangeSec`);
    return {
      ...castObj<BSlice>(sl), id, sourceId,
      ...(typeof sl.anchorId === 'string' ? { anchorId: sl.anchorId.trim() } : {}),
      ...optTrimFields(sl, ['regionId', 'keyframeId']),
    };
  });

  if (!isPlainRecord(raw.ontologyPool)) fail('Backup bundle is missing "ontologyPool" object.', 'ontologyPool');
  const pool = raw.ontologyPool;
  for (const k of ['entityTypes', 'relationTypes', 'lenses', 'memberships'] as const) reqArr(pool[k], `ontologyPool.${k}`);

  const etIds = new Set<string>();
  const entityTypes = validateList<OntologyEntityType>(pool.entityTypes, 'ontologyPool.entityTypes', 'entityType', false, etIds, (et, id, bp) => {
    if (typeof et.name !== 'string') fail(`Backup bundle "${bp}.name" must be a string.`, `${bp}.name`);
    return { ...castObj<OntologyEntityType>(et), id };
  });
  const rtIds = new Set<string>();
  const relationTypes = validateList<OntologyRelationType>(pool.relationTypes, 'ontologyPool.relationTypes', 'relationType', false, rtIds, (rt, id, bp) => {
    if (typeof rt.name !== 'string') fail(`Backup bundle "${bp}.name" must be a string.`, `${bp}.name`);
    const fromTypeId = reqFk(rt.fromTypeId, `${bp}.fromTypeId`, etIds, `Backup bundle "${bp}"`, 'entity type');
    const toTypeId = reqFk(rt.toTypeId, `${bp}.toTypeId`, etIds, `Backup bundle "${bp}"`, 'entity type');
    return { ...castObj<OntologyRelationType>(rt), id, fromTypeId, toTypeId };
  });
  const lensIds = new Set<string>();
  const lensSlugs = new Set<string>();
  const lenses = validateList<OntologyLensConfig>(pool.lenses, 'ontologyPool.lenses', 'lens', false, lensIds, (lens, id, bp) => {
    optStr(lens.slug, `${bp}.slug`);
    const slug = (typeof lens.slug === 'string' && lens.slug.trim() ? lens.slug : id).trim();
    reqUniqueKey(lensSlugs, slug, `Duplicate lens slug "${slug}" in backup bundle.`, `${bp}.slug`);
    const normList = <T>(val: unknown, sub: string): T[] | undefined =>
      val === undefined ? undefined : reqRecArr(val, `${bp}.${sub}`).map((e) => ({ ...castObj<T>(e), ...optTrimFields(e, ['id']) }));
    const eTypes = normList<OntologyEntityType>(lens.entityTypes, 'entityTypes');
    const rTypes = normList<OntologyRelationType>(lens.relationTypes, 'relationTypes');
    return {
      ...castObj<OntologyLensConfig>(lens), id, slug,
      ...(eTypes !== undefined ? { entityTypes: eTypes } : {}),
      ...(rTypes !== undefined ? { relationTypes: rTypes } : {}),
    };
  });
  const memIds = new Set<string>();
  const rawMemComp = new Set<string>();
  const memberships = validateList<BMembership>(pool.memberships, 'ontologyPool.memberships', 'membership', false, memIds, (m, id, bp) => {
    const lensId = reqStr(m.lensId, `${bp}.lensId`);
    if (m.memberKind !== 'entity' && m.memberKind !== 'relation') fail(`Backup bundle "${bp}.memberKind" must be "entity" or "relation".`, `${bp}.memberKind`);
    const entityTypeId = m.memberKind === 'entity'
      ? reqFk(m.entityTypeId, `${bp}.entityTypeId`, etIds, `Membership "${id}"`, 'entityTypeId') : null;
    const relationTypeId = m.memberKind === 'relation'
      ? reqFk(m.relationTypeId, `${bp}.relationTypeId`, rtIds, `Membership "${id}"`, 'relationTypeId') : null;
    const targetId = m.memberKind === 'entity' ? entityTypeId! : relationTypeId!;
    reqUniqueKey(rawMemComp, `${lensId}|${m.memberKind}|${targetId}`, `Duplicate membership (${lensId}, ${m.memberKind}, ${targetId}) in backup bundle.`, bp);
    return { ...castObj<BMembership>(m), id, lensId, memberKind: m.memberKind, entityTypeId, relationTypeId };
  });
  const resolvedLensSlugByRaw = resolveBundleMembershipLenses(
    lenses.map((l) => ({ id: l.id, slug: l.slug ?? l.id, entityTypes: l.entityTypes, relationTypes: l.relationTypes })),
    memberships,
  );
  const resMemComp = new Set<string>();
  memberships.forEach((m, i) => {
    const slug = resolvedLensSlugByRaw.get(m.lensId);
    if (!slug) fail(`Membership "${m.id}" references unknown lensId "${m.lensId}".`, `ontologyPool.memberships[${i}].lensId`);
    const targetId = m.memberKind === 'entity' ? m.entityTypeId! : m.relationTypeId!;
    const msg = `Duplicate resolved lens membership (${slug}, ${m.memberKind}, ${targetId}) in backup bundle.`;
    reqUniqueKey(resMemComp, `${slug}|${m.memberKind}|${targetId}`, msg, `ontologyPool.memberships[${i}]`);
  });

  if (!isPlainRecord(raw.knowledgeGraph)) fail('Backup bundle is missing "knowledgeGraph" object.', 'knowledgeGraph');
  const kg = raw.knowledgeGraph;
  for (const k of ['canonicalNodes', 'mentions', 'relations', 'tripleSlices', 'overrides'] as const) reqArr(kg[k], `knowledgeGraph.${k}`);

  const nodeIds = new Set<string>();
  const canonicalNodes = validateList<BNode>(kg.canonicalNodes, 'knowledgeGraph.canonicalNodes', 'canonicalNode', false, nodeIds, (n, id, bp) => {
    const primaryTypeId = reqFk(n.primaryTypeId, `${bp}.primaryTypeId`, etIds, `Canonical node "${id}"`, 'primaryTypeId');
    if (n.aliases !== undefined && n.aliases !== null) reqStrArr(n.aliases, `${bp}.aliases`);
    if (n.mergedIntoId !== undefined && n.mergedIntoId !== null && typeof n.mergedIntoId !== 'string') {
      fail(`Backup bundle "${bp}.mergedIntoId" must be a string or null.`, `${bp}.mergedIntoId`);
    }
    if (n.userLayoutX !== undefined && n.userLayoutX !== null) reqFin(n.userLayoutX, `${bp}.userLayoutX`);
    if (n.userLayoutY !== undefined && n.userLayoutY !== null) reqFin(n.userLayoutY, `${bp}.userLayoutY`);
    if (n.layoutPinned !== undefined && n.layoutPinned !== null && typeof n.layoutPinned !== 'boolean') {
      fail(`Backup bundle "${bp}.layoutPinned" must be a boolean or null.`, `${bp}.layoutPinned`);
    }
    const mergedIntoId = typeof n.mergedIntoId === 'string' && n.mergedIntoId.trim() ? n.mergedIntoId.trim() : null;
    return {
      ...castObj<BNode>(n), id, primaryTypeId, mergedIntoId,
      ...(n.userLayoutX !== undefined ? { userLayoutX: n.userLayoutX as number | null } : {}),
      ...(n.userLayoutY !== undefined ? { userLayoutY: n.userLayoutY as number | null } : {}),
      ...(n.layoutPinned !== undefined ? { layoutPinned: n.layoutPinned as boolean | null } : {}),
    };
  });
  canonicalNodes.forEach((n, i) => {
    if (n.mergedIntoId && !nodeIds.has(n.mergedIntoId)) {
      fail(`Canonical node "${n.id}" references unknown mergedIntoId "${n.mergedIntoId}".`, `knowledgeGraph.canonicalNodes[${i}].mergedIntoId`);
    }
  });

  const mentionIds = new Set<string>();
  const mentions = validateList<BMention>(kg.mentions, 'knowledgeGraph.mentions', 'entityMention', false, mentionIds, (m, id, bp) => {
    const canonicalNodeId = reqFk(m.canonicalNodeId, `${bp}.canonicalNodeId`, nodeIds, `Entity mention "${id}"`, 'canonicalNodeId');
    const entityTypeId = reqFk(m.entityTypeId, `${bp}.entityTypeId`, etIds, `Entity mention "${id}"`, 'entityTypeId');
    const sourceId = reqFk(m.sourceId, `${bp}.sourceId`, sourceIds, `Entity mention "${id}"`, 'sourceId');
    optStr(m.sliceId, `${bp}.sliceId`);
    return { ...castObj<BMention>(m), id, canonicalNodeId, entityTypeId, sourceId, ...optTrimFields(m, ['sliceId', 'anchorId', 'segmentId', 'regionId']) };
  });

  const relIds = new Set<string>();
  const relComp = new Set<string>();
  const relations = validateList<BRelation>(kg.relations, 'knowledgeGraph.relations', 'relation', false, relIds, (r, id, bp) => {
    const relationTypeId = reqFk(r.relationTypeId, `${bp}.relationTypeId`, rtIds, `Relation "${id}"`, 'relationTypeId');
    const fromNodeId = reqFk(r.fromNodeId, `${bp}.fromNodeId`, nodeIds, `Relation "${id}"`, 'fromNodeId');
    const toNodeId = reqFk(r.toNodeId, `${bp}.toNodeId`, nodeIds, `Relation "${id}"`, 'toNodeId');
    const relKey = `${fromNodeId}|${relationTypeId}|${toNodeId}`;
    reqUniqueKey(relComp, relKey, `Duplicate relation (${fromNodeId}, ${relationTypeId}, ${toNodeId}) in backup bundle.`, bp);
    const sourceIdsArr = r.sourceIds === undefined ? [] : reqStrArr(r.sourceIds, `${bp}.sourceIds`).map((s) => s.trim()).filter(Boolean);
    const sliceIdsArr = r.sliceIds === undefined ? [] : reqStrArr(r.sliceIds, `${bp}.sliceIds`).map((s) => s.trim()).filter(Boolean);
    return { ...castObj<BRelation>(r), id, relationTypeId, fromNodeId, toNodeId, sourceIds: sourceIdsArr, sliceIds: sliceIdsArr };
  });

  const tsIds = new Set<string>();
  const tsPair = new Set<string>();
  const tripleSlices = validateList<BTripleSlice>(kg.tripleSlices, 'knowledgeGraph.tripleSlices', 'tripleSlice', false, tsIds, (ts, id, bp) => {
    const tripleId = reqFk(ts.tripleId, `${bp}.tripleId`, relIds, `TripleSlice "${id}"`, 'tripleId');
    const sliceId = reqFk(ts.sliceId, `${bp}.sliceId`, sliceIds, `TripleSlice "${id}"`, 'sliceId');
    const sourceId = ts.sourceId !== undefined && ts.sourceId !== null
      ? reqFk(ts.sourceId, `${bp}.sourceId`, sourceIds, `TripleSlice "${id}"`, 'sourceId') : '';
    reqUniqueKey(tsPair, `${tripleId}|${sliceId}`, `Duplicate tripleSlice (${tripleId}, ${sliceId}) in backup bundle.`, bp);
    return { ...castObj<BTripleSlice>(ts), id, tripleId, sliceId, sourceId };
  });

  const ovIds = new Set<string>();
  const overrides = validateList<BOverride>(kg.overrides, 'knowledgeGraph.overrides', 'override', false, ovIds, (ov, id, bp) => {
    if (typeof ov.overrideKind !== 'string' || !VALID_OVERRIDE_KINDS.has(ov.overrideKind)) {
      fail(`Backup bundle "${bp}.overrideKind" is invalid.`, `${bp}.overrideKind`);
    }
    optRec(ov.payload, `${bp}.payload`);
    const trimNull = (f: string) => {
      optStr(ov[f], `${bp}.${f}`);
      return typeof ov[f] === 'string' ? (ov[f] as string).trim() || null : null;
    };
    return {
      ...castObj<BOverride>(ov), id, overrideKind: ov.overrideKind as UserGraphOverrideKind,
      targetNodeId: trimNull('targetNodeId'), mergedIntoNodeId: trimNull('mergedIntoNodeId'),
      targetEdgeId: trimNull('targetEdgeId'), fromNodeId: trimNull('fromNodeId'),
      relationTypeId: trimNull('relationTypeId'), toNodeId: trimNull('toNodeId'),
    };
  });

  const artIds = new Set<string>();
  const artKv = new Set<string>();
  const artifacts = validateList<BArtifact>(raw.artifacts, 'artifacts', 'artifact', true, artIds, (art, id, bp) => {
    let kind: string | undefined;
    if (art.kind !== undefined && art.kind !== null) {
      if (typeof art.kind !== 'string' || !VALID_ARTIFACT_KINDS.has(art.kind)) fail(`Backup bundle "${bp}.kind" is invalid.`, `${bp}.kind`);
      kind = art.kind;
    }
    let versionNo: number | undefined;
    if (typeof art.versionNo === 'number' || art.versionNo === null || art.versionNo === undefined) {
      if (art.versionNo !== undefined && art.versionNo !== null && (!Number.isInteger(art.versionNo) || art.versionNo < 1)) {
        fail(`Backup bundle "${bp}.versionNo" must be a positive integer.`, `${bp}.versionNo`);
      }
      versionNo = typeof art.versionNo === 'number' ? art.versionNo : undefined;
    } else fail(`Backup bundle "${bp}.versionNo" must be a positive integer.`, `${bp}.versionNo`);
    if (kind !== undefined && versionNo !== undefined) {
      reqUniqueKey(artKv, `${kind}|${versionNo}`, `Duplicate artifact (kind="${kind}", versionNo=${versionNo}) in backup bundle.`, bp);
    }
    if (art.sections !== undefined) reqRecArr(art.sections, `${bp}.sections`);
    if (art.evidenceGaps !== undefined) reqRecArr(art.evidenceGaps, `${bp}.evidenceGaps`);
    for (const k of ['title', 'subtitle', 'markdownContent', 'customPrompt', 'parentArtifactId', 'createdAt'] as const) optStr(art[k], `${bp}.${k}`);
    return { ...castObj<BArtifact>(art), id, ...(typeof art.parentArtifactId === 'string' ? { parentArtifactId: art.parentArtifactId.trim() || null } : {}) };
  });

  const msgIds = new Set<string>();
  const agentMessages = validateList<BMessage>(raw.agentMessages, 'agentMessages', 'agentMessage', true, msgIds, (msg, id, bp) => {
    optStr(msg.text, `${bp}.text`);
    if (msg.actions !== undefined && msg.actions !== null) reqRecArr(msg.actions, `${bp}.actions`);
    optRec(msg.pageUpdate, `${bp}.pageUpdate`);
    optRec(msg.artifact, `${bp}.artifact`);
    return { ...castObj<BMessage>(msg), id, ...(typeof msg.artifactId === 'string' ? { artifactId: msg.artifactId.trim() || null } : {}) };
  });

  return {
    ...(raw as unknown as ProjectExportBundle),
    project: {
      ...(raw.project as unknown as ProjectExportBundle['project']),
      title: projectTitle,
      ...(typeof raw.project.activeLensId === 'string' ? { activeLensId: raw.project.activeLensId.trim() || null } : {}),
    },
    themes, sources, sourceAnchors, slices,
    ontologyPool: { entityTypes, relationTypes, lenses, memberships },
    knowledgeGraph: { canonicalNodes, mentions, relations, tripleSlices, overrides },
    artifacts, agentMessages,
  };
}

export type SourceMediaFamily = 'image' | 'pdf' | 'audio' | 'video' | 'text';
export const cleanMediaMimeType = (mimeType?: string | null): string => (mimeType ?? '').split(';')[0]!.trim().toLowerCase();
const lowerPosixExt = (f?: string | null): string => {
  const n = (f ?? '').trim().replace(/\\/g, '/');
  return n ? path.posix.extname(n).toLowerCase() : '';
};
export const classifySourceMediaFamily = (input: {
  modality: SourceModality; mimeType?: string | null; filename?: string | null;
}): SourceMediaFamily =>
  input.modality === 'image' || input.modality === 'audio' || input.modality === 'video' ? input.modality
    : cleanMediaMimeType(input.mimeType) === 'application/pdf' || lowerPosixExt(input.filename) === '.pdf' ? 'pdf' : 'text';
export function classifyUploadedMediaFamily(input: { mimeType?: string | null; filename?: string | null }): SourceMediaFamily | null {
  const mime = cleanMediaMimeType(input.mimeType);
  if (mime === 'application/pdf' || lowerPosixExt(input.filename) === '.pdf') return 'pdf';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  return TEXT_UPLOAD_MIMES.has(mime) ? 'text' : null;
}

const MEDIA_LABELS: Record<SourceMediaFamily | 'unknown', string> = {
  image: 'an image file', pdf: 'a PDF document', audio: 'an audio file', video: 'a video file', text: 'a text document', unknown: 'an unrecognized file type',
};

export class IncompatibleMediaTypeError extends Error {
  public readonly statusCode = 422;
  public readonly code = 'INCOMPATIBLE_MEDIA_TYPE';
  public readonly expectedModality: SourceModality;
  public readonly expectedMediaFamily: SourceMediaFamily;
  public readonly actualMediaFamily: SourceMediaFamily | 'unknown';
  public readonly actualMimeType: string;
  constructor(p: {
    expectedModality: SourceModality; expectedMediaFamily: SourceMediaFamily;
    actualMediaFamily: SourceMediaFamily | 'unknown'; actualMimeType: string; message?: string;
  }) {
    const mime = cleanMediaMimeType(p.actualMimeType) || 'application/octet-stream';
    const msg = `Incompatible media type: this source expects ${MEDIA_LABELS[p.expectedMediaFamily]}, `
      + `but received ${MEDIA_LABELS[p.actualMediaFamily]} (${mime}).`;
    super(p.message ?? msg);
    this.name = 'IncompatibleMediaTypeError';
    this.expectedModality = p.expectedModality;
    this.expectedMediaFamily = p.expectedMediaFamily;
    this.actualMediaFamily = p.actualMediaFamily;
    this.actualMimeType = mime;
  }
}

export class SourceNotFoundError extends Error {
  public readonly statusCode = 404;
  public readonly code = 'SOURCE_NOT_FOUND';
  constructor(projectId: string, sourceId: string) {
    super(`Source "${sourceId}" not found in project "${projectId}".`);
    this.name = 'SourceNotFoundError';
  }
}

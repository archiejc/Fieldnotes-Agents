import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { and, asc, eq, sql } from 'drizzle-orm';
import type {
  AgentMessage,
  PageUpdateNotice,
  ProjectThemeItem,
  SourceAnchorKind,
  SourceModality,
} from '../../../src/domain/data';
import { case04TemplateId } from '../../../src/domain/case04Ids';
import * as schema from '../../db/schema';
import {
  ProjectNotFoundError,
  hydrateWorkspaceState,
} from '../../db/workspaceHydrator';
import {
  createDefaultModalityParser,
  formatTimeRangeLocator,
  inferSourceModality,
  isBinaryMediaInput,
  type ModalityParserAdapter,
  type ParsedAnchorDraft,
} from '../../parsers/modalityParser';
import { resolveSkillMarkdownPath } from '../../runtimePaths';
import {
  ModelNotConfiguredError,
  loadSkillMarkdown,
  normalizeEmbeddingTo768,
  type SkillExecutionContext,
  type SkillModule,
} from '../types';
import {
  LlmSliceSynthesisSchema,
  MultimodalSlicerInputSchema,
  MultimodalSlicerOutputSchema,
  type LlmSliceSynthesisPayload,
  type MultimodalSlicerInput,
  type MultimodalSlicerOutput,
} from './schema';

const SKILL_MD_PATH = resolveSkillMarkdownPath('multimodal-slicer', import.meta.url);

export interface CreateMultimodalSlicerOptions {
  parser?: ModalityParserAdapter;
}

function formatHHMM(date = new Date()): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function sanitizePgText(raw: string): string {
  return (raw ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
}

function normalizeThemeSlug(raw: string): string {
  const slug = (raw ?? '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  if (!slug || slug === 'all') {
    return '';
  }
  return slug;
}

function humanizeSlug(slug: string): string {
  return slug
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function defaultMethodForAnchor(
  modality: SourceModality,
  kind: SourceAnchorKind,
  parserId?: string,
): string {
  if (modality === 'audio') {
    return kind === 'audio_event' ? 'ASR + Acoustic' : 'ASR + Audio';
  }
  if (modality === 'image') {
    return 'Vision Crop';
  }
  if (modality === 'video') {
    return kind === 'video_keyframe' ? 'Video Keyframe' : 'Video Motion';
  }
  const isPPStructure = parserId === 'pp-structure-v3';
  switch (kind) {
    case 'table':
      return isPPStructure ? 'PP-TableMagic' : 'OCR Table';
    case 'formula':
      return isPPStructure ? 'PP-FormulaNet' : 'OCR Formula';
    case 'figure':
      return isPPStructure ? 'PP-Chart2Table / Figure' : 'OCR Figure';
    case 'footnote':
      return isPPStructure ? 'PP-DocLayout Footnote' : 'OCR Footnote';
    case 'speaker_turn':
      return 'Speaker Turn';
    default:
      return isPPStructure ? 'PP-DocBlockLayout' : 'Field Record';
  }
}

function defaultFilenameForNote(title: string, modality: SourceModality): string {
  const stem =
    title
      .trim()
      .replace(/[^A-Za-z0-9\u4E00-\u9FFF_-]+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 40) || 'Field_Note';
  if (modality === 'audio') return `${stem}.txt`;
  if (modality === 'image') return `${stem}.txt`;
  if (modality === 'video') return `${stem}.txt`;
  return `${stem}.md`;
}

function detectBufferMimeType(
  buf: Buffer | undefined,
  hintFilename?: string | null,
  hintModality?: SourceModality | null,
): string {
  if (!buf || buf.byteLength < 4) return '';
  if (buf.byteLength >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }
  if (
    buf.byteLength >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return 'audio/wav';
  }
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.subarray(0, 4).toString('ascii') === 'OggS') {
    return 'audio/ogg';
  }
  if (buf.subarray(0, 3).toString('ascii') === 'ID3' || (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0)) {
    return 'audio/mpeg';
  }
  if (buf.byteLength >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const lowerHint = (hintFilename ?? '').toLowerCase();
    if (hintModality === 'audio' || lowerHint.endsWith('.m4a')) {
      return 'audio/mp4';
    }
    return 'video/mp4';
  }
  return '';
}

function inferDefaultMimeType(
  filename: string,
  modality: SourceModality,
  hasBinary: boolean,
): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  if (lower.endsWith('.m4a')) return 'audio/mp4';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text/markdown; charset=utf-8';
  if (!hasBinary) return 'text/plain; charset=utf-8';
  if (modality === 'audio') return 'audio/wav';
  if (modality === 'image') return 'image/png';
  if (modality === 'video') return 'video/mp4';
  return 'application/pdf';
}

function extractHeuristicSignals(
  text: string,
  title: string,
  existingProjectSignals: ReadonlyArray<string>,
): string[] {
  const combined = `${title} ${text}`;
  const lowerCombined = combined.toLowerCase();
  const signals: string[] = [];
  const seen = new Set<string>();

  const addSignal = (candidate: string): void => {
    const clean = candidate.replace(/\s+/g, ' ').trim().slice(0, 42);
    if (clean.length < 2) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    signals.push(clean);
  };

  // 1. Reuse existing project signals that appear verbatim in text
  for (const sig of existingProjectSignals) {
    if (sig.length >= 3 && lowerCombined.includes(sig.toLowerCase())) {
      addSignal(sig);
      if (signals.length >= 4) return signals;
    }
  }

  // 2. Numbered assets / equipment IDs (e.g. Lamp #07, Relay R-04, Pole 12, Ticket #402)
  const assetRegex = /\b(?:[A-Z][a-zA-Z]+)\s*(?:#|[A-Z]-)?\d{1,4}[A-Za-z]?\b/g;
  let match: RegExpExecArray | null;
  while ((match = assetRegex.exec(combined)) !== null) {
    addSignal(match[0]);
    if (signals.length >= 4) return signals;
  }

  // 3. Quantitative measurements (e.g. 1.8 lux, 21:05, 440 Hz, 18 dB)
  const metricRegex = /\b\d+(?:\.\d+)?\s*(?:lux|lx|hz|db|kv|v|a|ma|sec|min|m|cm|%)\b/gi;
  while ((match = metricRegex.exec(combined)) !== null) {
    addSignal(match[0]);
    if (signals.length >= 4) return signals;
  }

  // 4. Multi-word capitalized domain phrases
  const capPhraseRegex = /\b[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,}){1,2}\b/g;
  while ((match = capPhraseRegex.exec(text)) !== null) {
    addSignal(match[0]);
    if (signals.length >= 4) return signals;
  }

  if (signals.length === 0) {
    const cleanTitle = title.replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ').trim();
    addSignal(cleanTitle || 'Field Observation');
  }

  return signals.slice(0, 4);
}

function buildDeterministicSliceSynthesis(params: {
  sourceTitle: string;
  modality: SourceModality;
  anchors: ParsedAnchorDraft[];
  existingThemes: Array<typeof schema.projectThemes.$inferSelect>;
  existingSignals: string[];
  parserId?: string;
}): LlmSliceSynthesisPayload {
  const { sourceTitle, modality, anchors, existingThemes, existingSignals, parserId } = params;

  // For video dual-anchors (video_keyframe + paired audio_segment), prefer slicing primary anchors cleanly
  const candidateAnchors =
    modality === 'video' && anchors.some((a) => a.anchorKind === 'video_keyframe')
      ? anchors.filter((a) => a.anchorKind === 'video_keyframe')
      : anchors;
  const activeAnchors = candidateAnchors.length > 0 ? candidateAnchors : anchors;

  const newThemes: LlmSliceSynthesisPayload['newThemes'] = [];
  const knownSlugs = new Set(existingThemes.map((t) => t.slug));

  const deriveFallbackTheme = (): string => {
    const titleBase = sourceTitle
      .replace(/\.[a-z0-9]+$/i, '')
      .replace(/[_-]+/g, ' ')
      .trim();
    const slug = normalizeThemeSlug(titleBase) || 'field-observations';
    if (!knownSlugs.has(slug) && !newThemes.some((t) => t.slug === slug)) {
      const label = titleBase ? titleBase.slice(0, 44) : 'Field Observations';
      newThemes.push({
        slug,
        label,
        takeaway: `Empirical observations and measurements grounded in ${sourceTitle}.`,
        description: `Auto-clustered Stage 01 theme capturing evidence slices extracted from ${sourceTitle}.`,
      });
    }
    return slug;
  };

  const slices: LlmSliceSynthesisPayload['slices'] = activeAnchors.map((anc, idx) => {
    const lowerText = `${sourceTitle} ${anc.rawText}`.toLowerCase();
    const matchedThemeSlugs: string[] = [];

    for (const theme of existingThemes) {
      const slugWords = theme.slug.split('-').filter((w) => w.length >= 4);
      const labelWords = theme.label
        .toLowerCase()
        .split(/[^a-z0-9\u4e00-\u9fff]+/)
        .filter((w) => w.length >= 4);
      const keywordHit =
        lowerText.includes(theme.slug.toLowerCase()) ||
        lowerText.includes(theme.label.toLowerCase()) ||
        slugWords.some((w) => lowerText.includes(w)) ||
        labelWords.some((w) => lowerText.includes(w)) ||
        (theme.slug === 'contradiction' &&
          /contradict|mismatch|closed|unlit|dark|conflict|discrepanc/.test(lowerText)) ||
        (theme.slug === 'mobility' &&
          /detour|pedestrian|walk|footfall|alley|route|avoid|resident/.test(lowerText)) ||
        (theme.slug === 'hardware' &&
          /relay|lamp|lux|cabinet|oxid|voltage|breaker|circuit|meter|buzz/.test(lowerText));

      if (keywordHit && !matchedThemeSlugs.includes(theme.slug)) {
        matchedThemeSlugs.push(theme.slug);
      }
    }

    if (matchedThemeSlugs.length === 0) {
      matchedThemeSlugs.push(deriveFallbackTheme());
    }

    const cleanText = anc.rawText.replace(/\s+/g, ' ').trim();
    const firstSentence = extractCleanLeadSentence(cleanText);
    const latexStr =
      typeof anc.structuredPayloadJson?.latex === 'string'
        ? anc.structuredPayloadJson.latex
        : cleanText;
    const figCapStr =
      typeof anc.structuredPayloadJson?.figureCaption === 'string'
        ? anc.structuredPayloadJson.figureCaption
        : firstSentence;
    const rawCandidateHeadline =
      anc.anchorKind === 'table'
        ? firstSentence.slice(0, 84) || `${sourceTitle} · Structured Table (${anc.locator})`
        : anc.anchorKind === 'formula'
          ? `${anc.locator} · ${latexStr.slice(0, 64)}`
          : anc.anchorKind === 'figure'
            ? figCapStr.slice(0, 84) || `${sourceTitle} · Visual Figure (${anc.locator})`
            : anc.speaker
              ? `${anc.speaker}: ${firstSentence.slice(0, 68)}`
              : firstSentence.slice(0, 78) || `${sourceTitle} · Slice ${idx + 1}`;
    const headline = sanitizeSliceHeadline({
      candidate: rawCandidateHeadline,
      cleanText,
      locator: anc.locator,
      sourceTitle,
      idx,
    });

    const fields: Array<{ label: string; value: string }> = [
      { label: 'Anchor Kind', value: anc.anchorKind },
      { label: 'Locator', value: anc.locator },
    ];
    if (anc.speaker) {
      fields.push({ label: 'Speaker', value: anc.speaker });
    }
    if (anc.pageNo !== null) {
      fields.push({ label: 'Page', value: String(anc.pageNo) });
    }

    const rawQuote = cleanText.slice(0, 1200) || null;
    let highlightSpan: string | null = null;
    if (rawQuote) {
      if (firstSentence.length >= 16 && firstSentence.length <= 120 && rawQuote.startsWith(firstSentence)) {
        highlightSpan = firstSentence;
      } else if (rawQuote.length <= 84) {
        highlightSpan = rawQuote;
      } else {
        const rough = rawQuote.slice(0, 84);
        const lastSpace = rough.lastIndexOf(' ');
        highlightSpan = lastSpace >= 36 ? rough.slice(0, lastSpace) : rough;
      }
    }

    return {
      anchorId: anc.id,
      method: defaultMethodForAnchor(modality, anc.anchorKind, parserId),
      headline,
      summary: cleanText.slice(0, 260) || headline,
      fields,
      signals: extractHeuristicSignals(anc.rawText, sourceTitle, existingSignals),
      themeSlugs: matchedThemeSlugs.slice(0, 2),
      epistemicBoundary: `Directly documents ${anc.anchorKind.replace(/_/g, ' ')} evidence at ${anc.locator} in "${sourceTitle}", but cannot establish systemic or cross-temporal causality without independent multi-source corroboration.`,
      rawQuote,
      highlightSpan,
    };
  });

  return { newThemes, slices };
}

function extractCleanLeadSentence(cleanText: string): string {
  if (!cleanText) return '';
  const protectedText = cleanText
    .replace(
      /\b(Fig|Figs|Tab|Eq|Eqs|Sec|Secs|No|Nos|Vol|pp|Dr|Prof|Mr|Ms|Mrs|St|al|vs|etc|e\.g|i\.e)\.\s+/gi,
      '$1.\u00A0',
    )
    .replace(/\b([A-Z])\.\s+/g, '$1.\u00A0');
  const parts = protectedText
    .split(/(?<=[.!?。！？])\s+/)
    .map((p) => p.replace(/\u00A0/g, ' ').trim())
    .filter(Boolean);
  for (const part of parts) {
    const hasCjk = /[\u4E00-\u9FFF]/.test(part);
    if ((hasCjk && part.length >= 6) || part.length >= 16) {
      return part;
    }
  }
  return cleanText;
}

function sanitizeSliceHeadline(params: {
  candidate: string;
  cleanText: string;
  locator: string;
  sourceTitle: string;
  idx: number;
}): string {
  const trimmed = params.candidate.replace(/\s+/g, ' ').trim();
  const hasCjk = /[\u4E00-\u9FFF]/.test(trimmed);
  const isInitialOrStub =
    !trimmed ||
    /^(?:[A-Z]\.\s*){1,4}$/.test(trimmed) ||
    (!hasCjk && trimmed.length < 10) ||
    (hasCjk && trimmed.length < 4);

  let chosen = isInitialOrStub
    ? extractCleanLeadSentence(params.cleanText).slice(0, 80).trim()
    : trimmed;

  const sectionFromLocator =
    params.locator
      .split('·')
      .slice(1)
      .join('·')
      .replace(/\s*\(§\d+\)\s*$/, '')
      .trim() || '';

  if (/^[a-z,;)\]]/.test(chosen)) {
    const cleanedTail = chosen.replace(/^[,;)\]\s]+/, '').trim();
    const capTail = cleanedTail
      ? `${cleanedTail[0]!.toUpperCase()}${cleanedTail.slice(1)}`
      : '';
    chosen =
      sectionFromLocator && capTail
        ? `${sectionFromLocator}: ${capTail}`.slice(0, 82)
        : capTail || chosen;
  }

  if (
    !chosen ||
    /^(?:[A-Z]\.\s*){1,4}$/.test(chosen) ||
    (!/[\u4E00-\u9FFF]/.test(chosen) && chosen.length < 10)
  ) {
    return sectionFromLocator
      ? `${sectionFromLocator} (${params.locator.split('·')[0]!.trim()})`
      : `${params.sourceTitle} · ${params.locator || `Slice ${params.idx + 1}`}`;
  }

  return chosen;
}

function maxNumericIdSuffix(ids: Iterable<string>, prefix: string): number {
  let max = 0;
  const re = new RegExp(`^${prefix}(\\d+)$`);
  for (const id of ids) {
    // Uploads inside a namespaced sample must not reuse its template numbers.
    const m = re.exec(case04TemplateId(id));
    if (m) {
      const parsed = Number.parseInt(m[1]!, 10);
      if (Number.isFinite(parsed) && parsed > max) {
        max = parsed;
      }
    }
  }
  return max;
}

async function cleanupBlobBestEffort(
  blobStorage: SkillExecutionContext['blobStorage'],
  projectId: string,
  blobKey: string | null | undefined,
): Promise<void> {
  if (!blobKey) return;
  try {
    if (blobStorage.deleteBlob) {
      await blobStorage.deleteBlob(projectId, blobKey);
      return;
    }
    if (blobStorage.mode !== 'local') return;
    const info = await blobStorage.getBlobStreamUrl(projectId, blobKey);
    if (info.kind === 'local_path') {
      await fsp.rm(info.absolutePath, { force: true }).catch(() => undefined);
      await fsp.rm(`${info.absolutePath}.meta.json`, { force: true }).catch(() => undefined);
    }
  } catch {
    // Preserve the outcome of the database operation if blob cleanup fails.
  }
}

function allocateNextSourceId(existingIds: Set<string>, startNum: number): string {
  let n = Math.max(1, startNum);
  while (existingIds.has(`SRC-${String(n).padStart(2, '0')}`)) {
    n += 1;
  }
  const id = `SRC-${String(n).padStart(2, '0')}`;
  existingIds.add(id);
  return id;
}

function allocateNextSliceId(existingIds: Set<string>, startNum: number): string {
  let n = Math.max(1, startNum);
  while (existingIds.has(`SLC-${String(n).padStart(2, '0')}`)) {
    n += 1;
  }
  const id = `SLC-${String(n).padStart(2, '0')}`;
  existingIds.add(id);
  return id;
}

export function createMultimodalSlicerSkill(
  options?: CreateMultimodalSlicerOptions,
): SkillModule<MultimodalSlicerInput, MultimodalSlicerOutput> {
  const parserAdapter = options?.parser ?? createDefaultModalityParser();

  return {
    name: 'multimodal-slicer',
    slot: 'multimodal_ingest',
    skillMdPath: SKILL_MD_PATH,
    inputSchema: MultimodalSlicerInputSchema,
    outputSchema: MultimodalSlicerOutputSchema,

    async run(
      rawInput: MultimodalSlicerInput,
      ctx: SkillExecutionContext,
    ): Promise<MultimodalSlicerOutput> {
      const startedAt = new Date();
      const startMs = Date.now();
      const skillDoc = loadSkillMarkdown(SKILL_MD_PATH);
      const input = MultimodalSlicerInputSchema.parse(rawInput ?? {});

      // 1. Verify project exists and preload Stage 01 + global PK inventory (outside transaction)
      const [
        projectRows,
        existingSources,
        existingThemes,
        existingSlices,
        allGlobalSources,
        allGlobalAnchors,
        allGlobalSlices,
      ] = await Promise.all([
        ctx.db
          .select()
          .from(schema.projects)
          .where(eq(schema.projects.id, ctx.projectId)),
        ctx.db
          .select()
          .from(schema.sources)
          .where(eq(schema.sources.projectId, ctx.projectId))
          .orderBy(asc(schema.sources.sortOrder), asc(schema.sources.id)),
        ctx.db
          .select()
          .from(schema.projectThemes)
          .where(eq(schema.projectThemes.projectId, ctx.projectId))
          .orderBy(asc(schema.projectThemes.sortOrder), asc(schema.projectThemes.id)),
        ctx.db
          .select({
            id: schema.dataSlices.id,
            signals: schema.dataSlices.signals,
            sortOrder: schema.dataSlices.sortOrder,
          })
          .from(schema.dataSlices)
          .where(eq(schema.dataSlices.projectId, ctx.projectId)),
        ctx.db
          .select({
            id: schema.sources.id,
            projectId: schema.sources.projectId,
          })
          .from(schema.sources),
        ctx.db
          .select({
            id: schema.sourceAnchors.id,
            sourceId: schema.sourceAnchors.sourceId,
            projectId: schema.sourceAnchors.projectId,
          })
          .from(schema.sourceAnchors),
        ctx.db
          .select({
            id: schema.dataSlices.id,
            sourceId: schema.dataSlices.sourceId,
            projectId: schema.dataSlices.projectId,
          })
          .from(schema.dataSlices),
      ]);

      const project = projectRows[0];
      if (!project) {
        throw new ProjectNotFoundError(ctx.projectId);
      }

      const requestedSourceId = input.sourceId?.trim() || null;
      if (requestedSourceId) {
        const globalOwner = allGlobalSources.find((s) => s.id === requestedSourceId);
        if (globalOwner && globalOwner.projectId !== ctx.projectId) {
          throw new Error(
            `Source ID "${requestedSourceId}" already exists in another project ("${globalOwner.projectId}").`,
          );
        }
      }

      const existingSource = requestedSourceId
        ? existingSources.find((s) => s.id === requestedSourceId)
        : undefined;

      // 2. Resolve binary buffer / text payload BEFORE checking slot gate or writing blobs
      const hasFreshInlineUpload = Boolean(
        input.fileBase64 && input.fileBase64.trim().length > 0 && !input.blobKey?.trim(),
      );
      const hasNewBlobKey = Boolean(
        input.blobKey && input.blobKey.trim() && input.blobKey.trim() !== existingSource?.blobKey,
      );
      const hasFreshTextNoteOnly = Boolean(
        input.content !== null &&
          input.content !== undefined &&
          !hasFreshInlineUpload &&
          !input.blobKey?.trim(),
      );
      const previousBlobKey = existingSource?.blobKey ?? null;

      const dataUriMimeMatch = input.fileBase64
        ? /^data:([^;,]+);base64,/i.exec(input.fileBase64.trim())
        : null;
      const dataUriMimeType = dataUriMimeMatch?.[1]?.trim() || '';

      let buffer: Buffer | undefined;
      let resolvedBlobKey =
        input.blobKey?.trim() ||
        (hasFreshInlineUpload || hasFreshTextNoteOnly ? null : previousBlobKey);
      let resolvedMimeType =
        input.mimeType?.trim() ||
        dataUriMimeType ||
        (hasFreshInlineUpload || hasNewBlobKey || hasFreshTextNoteOnly
          ? ''
          : (existingSource?.mimeType || ''));
      let localPath: string | undefined;

      if (input.fileBase64 && input.fileBase64.trim().length > 0) {
        const cleanB64 = input.fileBase64
          .trim()
          .replace(/^data:[^;]+;base64,/, '');
        buffer = Buffer.from(cleanB64, 'base64');
        if (!resolvedMimeType && !input.filename?.trim()) {
          resolvedMimeType = detectBufferMimeType(buffer, input.filename, input.modality);
        }
      } else if (resolvedBlobKey) {
        const readRes = await ctx.blobStorage.readBlobBuffer(ctx.projectId, resolvedBlobKey);
        buffer = readRes.buffer;
        if (!resolvedMimeType) {
          resolvedMimeType = readRes.mimeType;
        }
        const streamInfo = await ctx.blobStorage.getBlobStreamUrl(ctx.projectId, resolvedBlobKey);
        if (streamInfo.kind === 'local_path') {
          localPath = streamInfo.absolutePath;
        }
      }

      const hasNewMediaTypeHint = Boolean(
        hasFreshInlineUpload ||
          hasNewBlobKey ||
          input.mimeType?.trim() ||
          input.filename?.trim() ||
          (input.content !== null && input.content !== undefined),
      );
      const filenameForModalityHint =
        input.filename?.trim() ||
        (hasFreshInlineUpload || hasNewBlobKey || hasFreshTextNoteOnly
          ? undefined
          : existingSource?.filename);

      const rawModality = inferSourceModality(
        resolvedMimeType,
        filenameForModalityHint,
        input.modality ?? (hasNewMediaTypeHint ? null : (existingSource?.modality ?? null)),
      );
      const rawTitle =
        input.title?.trim() ||
        existingSource?.title ||
        (input.filename
          ? path.basename(input.filename.trim(), path.extname(input.filename.trim()))
          : '') ||
        'Untitled Field Source';
      const rawFilename =
        input.filename?.trim() ||
        existingSource?.filename ||
        defaultFilenameForNote(rawTitle, rawModality);

      const isBinary = isBinaryMediaInput({
        mimeType: resolvedMimeType || null,
        filename: filenameForModalityHint ?? rawFilename,
        buffer,
        textContent: input.content ?? undefined,
      });

      if (!resolvedMimeType) {
        resolvedMimeType =
          detectBufferMimeType(buffer, input.filename, rawModality) ||
          inferDefaultMimeType(filenameForModalityHint ?? '', rawModality, isBinary);
      }

      const globalSourceIds = new Set(allGlobalSources.map((s) => s.id));
      const sourceId =
        existingSource?.id ||
        requestedSourceId ||
        allocateNextSourceId(
          globalSourceIds,
          Math.max(existingSources.length + 1, maxNumericIdSuffix(globalSourceIds, 'SRC-') + 1),
        );

      // 3. Parse source into granular PP-Structure-compatible anchors (outside transaction)
      // Precedence: explicit `parser` option (caller's own policy) > the application's
      // default parser carried by the execution context > this module's default.
      const activeParser = options?.parser ?? ctx.modalityParser ?? parserAdapter;
      const parseResult = await activeParser.parse(
        {
          projectId: ctx.projectId,
          sourceId,
          title: rawTitle,
          filename: rawFilename,
          mimeType: resolvedMimeType,
          modality: rawModality,
          buffer,
          localPath,
          textContent: input.content ?? undefined,
          dateRecorded: input.dateRecorded ?? existingSource?.dateRecorded ?? undefined,
        },
        {
          modelRouter: ctx.modelRouter,
          emitStep: ctx.emitStep,
        },
      );

      const modality = parseResult.modality;
      const usedGlobalAnchorIds = new Set(
        allGlobalAnchors
          .filter((a) => !(a.projectId === ctx.projectId && a.sourceId === sourceId))
          .map((a) => a.id),
      );
      const hasParseAcceleratorMeta =
        parseResult.parserMode !== undefined ||
        parseResult.accelerator !== undefined ||
        parseResult.elapsedMs !== undefined ||
        parseResult.fallbackUsed !== undefined ||
        parseResult.fallbackOccurred !== undefined ||
        parseResult.fallbackReason !== undefined ||
        parseResult.attemptedChain !== undefined ||
        parseResult.actualParserSource !== undefined;
      const anchors: ParsedAnchorDraft[] = parseResult.anchors.map((anc, idx) => {
        let candidateId =
          anc.id?.trim() || `${sourceId}-anc-${String(idx + 1).padStart(2, '0')}`;
        if (usedGlobalAnchorIds.has(candidateId)) {
          let suffix = idx + 1;
          while (usedGlobalAnchorIds.has(`${sourceId}-anc-${String(suffix).padStart(2, '0')}`)) {
            suffix += 1;
          }
          candidateId = `${sourceId}-anc-${String(suffix).padStart(2, '0')}`;
        }
        usedGlobalAnchorIds.add(candidateId);

        let structuredPayloadJson = anc.structuredPayloadJson;
        if (hasParseAcceleratorMeta) {
          const resolvedFallbackOccurred =
            anc.structuredPayloadJson?.fallbackOccurred ??
            parseResult.fallbackOccurred ??
            anc.structuredPayloadJson?.fallbackUsed ??
            parseResult.fallbackUsed;
          const resolvedActualSource =
            anc.structuredPayloadJson?.actualParserSource ??
            parseResult.actualParserSource ??
            anc.structuredPayloadJson?.parserMode ??
            parseResult.parserMode ??
            anc.structuredPayloadJson?.parserProvenance ??
            parseResult.provenance;
          structuredPayloadJson = {
            ...(anc.structuredPayloadJson ?? {}),
            ...(parseResult.provenance && !anc.structuredPayloadJson?.parserProvenance
              ? { parserProvenance: parseResult.provenance }
              : {}),
            ...(parseResult.parserMode !== undefined &&
            anc.structuredPayloadJson?.parserMode === undefined
              ? { parserMode: parseResult.parserMode }
              : {}),
            ...(parseResult.accelerator !== undefined &&
            anc.structuredPayloadJson?.accelerator === undefined
              ? { accelerator: parseResult.accelerator }
              : {}),
            ...(parseResult.elapsedMs !== undefined &&
            anc.structuredPayloadJson?.elapsedMs === undefined
              ? { elapsedMs: parseResult.elapsedMs }
              : {}),
            ...(parseResult.fallbackUsed !== undefined &&
            anc.structuredPayloadJson?.fallbackUsed === undefined
              ? { fallbackUsed: parseResult.fallbackUsed }
              : {}),
            ...(resolvedFallbackOccurred !== undefined
              ? { fallbackOccurred: resolvedFallbackOccurred }
              : {}),
            ...(parseResult.fallbackReason !== undefined &&
            anc.structuredPayloadJson?.fallbackReason === undefined
              ? { fallbackReason: parseResult.fallbackReason }
              : {}),
            ...(parseResult.attemptedChain !== undefined &&
            anc.structuredPayloadJson?.attemptedChain === undefined
              ? { attemptedChain: [...parseResult.attemptedChain] }
              : {}),
            ...(resolvedActualSource !== undefined
              ? { actualParserSource: resolvedActualSource }
              : {}),
          };
        }

        return {
          ...anc,
          id: candidateId,
          structuredPayloadJson,
        };
      });
      if (anchors.length === 0) {
        throw new Error('The source parser returned no usable anchors.');
      }
      const anchorMap = new Map(anchors.map((anchor) => [anchor.id, anchor]));

      const distinctSignals = Array.from(
        new Set(existingSlices.flatMap((sl) => sl.signals ?? [])),
      );

      // 4. Synthesize slices, dynamic project_themes, signals & epistemic_boundary (outside transaction)
      const isPPStructureDoc = parseResult.parserId === 'pp-structure-v3';
      const fastExtractConfigured = await ctx.modelRouter.isSlotConfigured('fast_extract');
      const multimodalConfigured = await ctx.modelRouter.isSlotConfigured('multimodal_ingest');
      const fastExtractKind = fastExtractConfigured
        ? await ctx.modelRouter.getSlotProviderKind?.('fast_extract').catch(() => null)
        : null;
      const isFastExtractSlowCli =
        fastExtractKind === 'codex_cli' ||
        fastExtractKind === 'antigravity_acp' ||
        fastExtractKind === 'pi_cli' ||
        fastExtractKind === 'claude_cli' ||
        fastExtractKind === 'dsh_cli';

      let synthesisSlot: 'multimodal_ingest' | 'fast_extract' | null = null;
      if (isPPStructureDoc) {
        if (fastExtractConfigured && (!isFastExtractSlowCli || !multimodalConfigured)) {
          synthesisSlot = 'fast_extract';
        } else if (multimodalConfigured) {
          synthesisSlot = 'multimodal_ingest';
        }
      } else if (isBinary) {
        if (multimodalConfigured) {
          synthesisSlot = 'multimodal_ingest';
        } else if (fastExtractConfigured) {
          synthesisSlot = 'fast_extract';
        }
      } else if (fastExtractConfigured) {
        synthesisSlot = 'fast_extract';
      } else if (multimodalConfigured) {
        synthesisSlot = 'multimodal_ingest';
      }

      let synthesisPayload: LlmSliceSynthesisPayload;
      let usedProviderId: string | null = parseResult.providerId;
      let usedModelId: string | null = parseResult.modelId;

      if (synthesisSlot) {
        ctx.emitStep?.(
          `Synthesizing Stage 01 slices, themes, signals & epistemic boundaries (${synthesisSlot})…`,
        );

        const themesPromptBlock =
          existingThemes.length > 0
            ? existingThemes
                .map(
                  (t) =>
                    `- slug="${t.slug}" | label="${t.label}" | takeaway="${t.takeaway}"`,
                )
                .join('\n')
            : '(No project themes yet — propose 2 to 4 concise analytical themes in `newThemes`.)';

        const signalsPromptBlock =
          distinctSignals.length > 0
            ? distinctSignals.slice(0, 40).join(', ')
            : '(No prior project signals yet.)';

        const SYNTH_BATCH_SIZE = 10;
        const anchorBatches: ParsedAnchorDraft[][] = [];
        for (let b = 0; b < anchors.length; b += SYNTH_BATCH_SIZE) {
          anchorBatches.push(anchors.slice(b, b + SYNTH_BATCH_SIZE));
        }

        const mergedNewThemes: LlmSliceSynthesisPayload['newThemes'] = [];
        const mergedSlices: LlmSliceSynthesisPayload['slices'] = [];
        const usingCliForSynthesis =
          synthesisSlot === 'fast_extract' && isFastExtractSlowCli;
        const MAX_CONCURRENT_BATCHES = usingCliForSynthesis
          ? 2
          : isPPStructureDoc
            ? 5
            : 3;
        const PP_BATCH_TIMEOUT_MS = usingCliForSynthesis ? 120_000 : 28_000;

        for (let w = 0; w < anchorBatches.length; w += MAX_CONCURRENT_BATCHES) {
          const windowBatches = anchorBatches.slice(w, w + MAX_CONCURRENT_BATCHES);
          const batchOutputs = await Promise.all(
            windowBatches.map(async (batchAnchors, relIdx) => {
              const batchNum = w + relIdx + 1;
              const anchorsPromptBlock = batchAnchors
                .map(
                  (a) =>
                    `[${a.id}] kind=${a.anchorKind} | locator="${sanitizePgText(a.locator)}"${a.speaker ? ` | speaker="${sanitizePgText(a.speaker)}"` : ''}\n${sanitizePgText(a.rawText).slice(0, 900)}`,
                )
                .join('\n\n');

              const coverageDirective = isPPStructureDoc
                ? `CRITICAL COVERAGE RULE (Batch ${batchNum}/${anchorBatches.length}): Emit ONE grounded slice for EVERY SINGLE anchor listed below (${batchAnchors.length} anchors -> ${batchAnchors.length} slices). Never drop, merge, or skip any anchorId.`
                : 'Parsed Source Anchors (every slice MUST reference a valid `anchorId` from this list):';

              const userPrompt = [
                `Project Title: ${project.title}`,
                `Source ID: ${sourceId} | Title: ${rawTitle} | Modality: ${modality} | Summary: ${sanitizePgText(parseResult.summary)}`,
                '',
                'Existing Project Themes (reuse matching `slug`s before proposing `newThemes`):',
                themesPromptBlock,
                '',
                `Existing Project Signals (reuse canonical naming when matching): ${signalsPromptBlock}`,
                '',
                coverageDirective,
                anchorsPromptBlock,
              ].join('\n');

              let timer: ReturnType<typeof setTimeout> | null = null;
              try {
                const llmPromise = ctx.modelRouter.generateStructured({
                  slot: synthesisSlot!,
                  schemaName: 'multimodal_slice_synthesis',
                  outputSchema: LlmSliceSynthesisSchema,
                  systemInstruction: skillDoc.body,
                  userPrompt,
                });
                const timeoutPromise = new Promise<never>((_resolve, reject) => {
                  timer = setTimeout(
                    () => reject(new Error(`Stage 01 slice synthesis batch ${batchNum} timed out`)),
                    PP_BATCH_TIMEOUT_MS,
                  );
                });
                return await Promise.race([llmPromise, timeoutPromise]);
              } catch (batchErr) {
                if (batchErr instanceof ModelNotConfiguredError) {
                  return null;
                }
                return null;
              } finally {
                if (timer) clearTimeout(timer);
              }
            }),
          );

          for (const synthRes of batchOutputs) {
            if (!synthRes) continue;
            if (!usedProviderId) usedProviderId = synthRes.providerId;
            if (!usedModelId) usedModelId = synthRes.modelId;
            for (const th of synthRes.data.newThemes ?? []) {
              if (!mergedNewThemes.some((x) => x.slug === th.slug)) {
                mergedNewThemes.push(th);
              }
            }
            mergedSlices.push(...(synthRes.data.slices ?? []));
          }
        }

        synthesisPayload = {
          newThemes: mergedNewThemes,
          slices: mergedSlices,
        };
      } else {
        ctx.emitStep?.('Synthesizing deterministic Stage 01 slices & epistemic boundaries…');
        synthesisPayload = buildDeterministicSliceSynthesis({
          sourceTitle: rawTitle,
          modality,
          anchors,
          existingThemes,
          existingSignals: distinctSignals,
          parserId: parseResult.parserId,
        });
      }

      const validSlices = synthesisPayload.slices.filter((slice) => anchorMap.has(slice.anchorId));

      // Guarantee 100% anchor-to-slice coverage on PP-StructureV3 multi-block documents so LLM compression
      // can never collapse a 20-page paper's extracted sections/tables/formulas/figures into 2 slices.
      if (isPPStructureDoc && validSlices.length < anchors.length) {
        const coveredIds = new Set(validSlices.map((s) => s.anchorId));
        const missingAnchors = anchors.filter((a) => !coveredIds.has(a.id));
        const availableThemeRows: Array<typeof schema.projectThemes.$inferSelect> = [
          ...existingThemes,
          ...(synthesisPayload.newThemes ?? []).map((t, idx) => ({
            id: `${ctx.projectId}::theme::${normalizeThemeSlug(t.slug || t.label) || `theme-${idx}`}`,
            projectId: ctx.projectId,
            slug: normalizeThemeSlug(t.slug || t.label) || `theme-${idx}`,
            label: t.label,
            takeaway: t.takeaway,
            description: t.description,
            origin: 'agent' as const,
            sortOrder: existingThemes.length + idx,
            createdAt: startedAt,
            updatedAt: startedAt,
          })),
        ];
        const backfill = buildDeterministicSliceSynthesis({
          sourceTitle: rawTitle,
          modality,
          anchors: missingAnchors,
          existingThemes: availableThemeRows,
          existingSignals: distinctSignals,
          parserId: parseResult.parserId,
        });

        const byAnchorOrder = new Map<string, LlmSliceSynthesisPayload['slices'][number]>();
        for (const sl of validSlices) {
          if (!byAnchorOrder.has(sl.anchorId)) byAnchorOrder.set(sl.anchorId, sl);
        }
        for (const sl of backfill.slices) {
          if (!byAnchorOrder.has(sl.anchorId)) byAnchorOrder.set(sl.anchorId, sl);
        }

        synthesisPayload = {
          newThemes: [...(synthesisPayload.newThemes ?? []), ...(backfill.newThemes ?? [])],
          slices: anchors
            .map((a) => byAnchorOrder.get(a.id))
            .filter((s): s is LlmSliceSynthesisPayload['slices'][number] => Boolean(s)),
        };
      } else {
        synthesisPayload = {
          ...synthesisPayload,
          slices: validSlices,
        };
      }

      if (synthesisPayload.slices.length === 0) {
        synthesisPayload = buildDeterministicSliceSynthesis({
          sourceTitle: rawTitle,
          modality,
          anchors,
          existingThemes,
          existingSignals: distinctSignals,
          parserId: parseResult.parserId,
        });
      }

      // 5. Reconcile dynamic project_themes so EVERY slice themeSlug has a backing row in `project_themes`
      const themeBySlug = new Map<
        string,
        { id: string; slug: string; label: string; takeaway: string; description: string; origin: 'seed' | 'agent' | 'user'; isNew: boolean }
      >();

      for (const t of existingThemes) {
        themeBySlug.set(t.slug, {
          id: t.id,
          slug: t.slug,
          label: t.label,
          takeaway: t.takeaway,
          description: t.description,
          origin: t.origin,
          isNew: false,
        });
      }

      for (const proposed of synthesisPayload.newThemes ?? []) {
        const slug = normalizeThemeSlug(proposed.slug || proposed.label);
        if (!slug || themeBySlug.has(slug)) continue;
        themeBySlug.set(slug, {
          id: `${ctx.projectId}::theme::${slug}`,
          slug,
          label: proposed.label.trim() || humanizeSlug(slug),
          takeaway:
            proposed.takeaway.trim() ||
            `Evidence slices clustered around ${proposed.label.trim() || humanizeSlug(slug)}.`,
          description:
            proposed.description.trim() ||
            proposed.takeaway.trim() ||
            `Dynamic Stage 01 theme induced from ${rawTitle}.`,
          origin: 'agent',
          isNew: true,
        });
      }

      const usedSliceIds = new Set(allGlobalSlices.map((s) => s.id));
      let nextSliceCounter = Math.max(
        existingSlices.length + 1,
        maxNumericIdSuffix(usedSliceIds, 'SLC-') + 1,
      );

      interface PreparedSliceRecord {
        id: string;
        anchorId: string;
        method: string;
        locator: string;
        headline: string;
        summary: string;
        fields: Array<{ label: string; value: string }>;
        signals: string[];
        themeSlugs: string[];
        epistemicBoundary: string;
        rawQuote: string | null;
        highlightSpan: string | null;
        audioRangeJson: [number, number] | null;
        videoRangeJson: [number, number] | null;
        regionId: string | null;
        keyframeId: string | null;
        embeddingText: string;
      }

      const preparedSlices: PreparedSliceRecord[] = synthesisPayload.slices.map((rawSl, sliceIdx) => {
        const backingAnchor = anchorMap.get(rawSl.anchorId)!;
        const sliceId = allocateNextSliceId(usedSliceIds, nextSliceCounter++);

        const cleanThemes: string[] = [];
        for (const rawSlug of rawSl.themeSlugs ?? []) {
          const slug = normalizeThemeSlug(rawSlug);
          if (!slug) continue;
          if (!themeBySlug.has(slug)) {
            const label = humanizeSlug(slug);
            themeBySlug.set(slug, {
              id: `${ctx.projectId}::theme::${slug}`,
              slug,
              label,
              takeaway: `Empirical observations related to ${label.toLowerCase()} in ${rawTitle}.`,
              description: `Stage 01 theme materialized from slice signals in ${rawTitle}.`,
              origin: 'agent',
              isNew: true,
            });
          }
          if (!cleanThemes.includes(slug)) {
            cleanThemes.push(slug);
          }
        }

        if (cleanThemes.length === 0) {
          const fallbackSlug =
            existingThemes[0]?.slug ||
            normalizeThemeSlug(rawTitle) ||
            'field-observations';
          if (!themeBySlug.has(fallbackSlug)) {
            const label = humanizeSlug(fallbackSlug);
            themeBySlug.set(fallbackSlug, {
              id: `${ctx.projectId}::theme::${fallbackSlug}`,
              slug: fallbackSlug,
              label,
              takeaway: `Empirical evidence extracted from ${rawTitle}.`,
              description: `Stage 01 theme induced from ${rawTitle}.`,
              origin: 'agent',
              isNew: true,
            });
          }
          cleanThemes.push(fallbackSlug);
        }

        const cleanSignals = Array.from(
          new Set(
            (rawSl.signals ?? [])
              .map((s) => s.trim())
              .filter((s) => s.length > 0),
          ),
        );
        const finalSignals =
          cleanSignals.length > 0
            ? cleanSignals.slice(0, 6)
            : extractHeuristicSignals(backingAnchor.rawText, rawTitle, distinctSignals);

        let audioRangeJson: [number, number] | null = null;
        let videoRangeJson: [number, number] | null = null;
        let regionId: string | null = null;
        let keyframeId: string | null = null;
        let sliceLocator = backingAnchor.locator;

        const { startSec, endSec } = backingAnchor;
        if (
          (modality === 'audio' || modality === 'video') &&
          startSec !== null && endSec !== null && endSec > startSec
        ) {
          if (modality === 'audio') audioRangeJson = [startSec, endSec];
          else videoRangeJson = [startSec, endSec];
          sliceLocator = formatTimeRangeLocator(startSec, endSec);
        }
        if (modality === 'image' && backingAnchor.anchorKind === 'image_region' && backingAnchor.bboxJson) {
          regionId = backingAnchor.id;
          const boxPrefix = backingAnchor.locator.split('·')[0]?.trim();
          sliceLocator = boxPrefix || backingAnchor.locator;
        }
        if (modality === 'video' && backingAnchor.anchorKind === 'video_keyframe' && startSec !== null) {
          keyframeId = backingAnchor.id;
        }

        const anchorText = sanitizePgText(backingAnchor.rawText).trim();
        const requestedQuote = rawSl.rawQuote ? sanitizePgText(rawSl.rawQuote).trim() : undefined;
        const preserveFullPdfAnchor =
          isPPStructureDoc &&
          (backingAnchor.anchorKind === 'paragraph' ||
            backingAnchor.anchorKind === 'figure' ||
            backingAnchor.anchorKind === 'footnote');
        const rawQuote =
          !preserveFullPdfAnchor && requestedQuote && anchorText.includes(requestedQuote)
            ? requestedQuote
            : anchorText.slice(0, 1200).replace(/[\uD800-\uDBFF]$/, '') || null;
        const requestedHighlight = rawSl.highlightSpan
          ? sanitizePgText(rawSl.highlightSpan).trim()
          : undefined;
        const highlightSpan =
          requestedHighlight && rawQuote?.includes(requestedHighlight)
            ? requestedHighlight
            : preserveFullPdfAnchor && requestedQuote && rawQuote?.includes(requestedQuote)
              ? requestedQuote
              : null;

        const rawHeadline = sanitizePgText(rawSl.headline).trim();
        const headline = sanitizeSliceHeadline({
          candidate: rawHeadline,
          cleanText: anchorText,
          locator: sanitizePgText(sliceLocator),
          sourceTitle: rawTitle,
          idx: sliceIdx,
        });
        const summary =
          sanitizePgText(rawSl.summary).trim() ||
          anchorText.slice(0, 260) ||
          headline;
        const epistemicBoundary =
          sanitizePgText(rawSl.epistemicBoundary).trim() ||
          `Directly documents ${backingAnchor.anchorKind.replace(/_/g, ' ')} at ${sliceLocator} in "${rawTitle}", but requires independent cross-source corroboration to generalize.`;

        return {
          id: sliceId,
          anchorId: backingAnchor.id,
          method: sanitizePgText(
            isPPStructureDoc &&
              (!rawSl.method.trim() || /^(?:field record|multimodal|gemini)/i.test(rawSl.method.trim()))
              ? defaultMethodForAnchor(modality, backingAnchor.anchorKind, parseResult.parserId)
              : rawSl.method.trim() ||
                  defaultMethodForAnchor(modality, backingAnchor.anchorKind, parseResult.parserId),
          ),
          locator: sanitizePgText(sliceLocator),
          headline,
          summary,
          fields: (rawSl.fields ?? []).map((f) => ({
            label: sanitizePgText(f.label),
            value: sanitizePgText(f.value),
          })),
          signals: finalSignals.map((s) => sanitizePgText(s)).filter(Boolean),
          themeSlugs: cleanThemes,
          epistemicBoundary,
          rawQuote,
          highlightSpan,
          audioRangeJson,
          videoRangeJson,
          regionId,
          keyframeId,
          // Rank anchored evidence semantically. Themes and signals also have their own filters.
          embeddingText: rawQuote ?? rawTitle,
        };
      });

      // 6. Compute 768-d normalized embeddings if `embedding` slot is configured (outside transaction)
      let sliceEmbeddings: Array<number[] | null> = preparedSlices.map(() => null);
      let resolvedEmbeddingModelId: string | null = null;
      let embeddingSpaceId: string | null = null;
      let embeddedSliceCount = 0;

      if (await ctx.modelRouter.isSlotConfigured('embedding')) {
        ctx.emitStep?.('Computing 768-d semantic slice embeddings…');
        try {
          const embRes = await ctx.modelRouter.embedTexts(
            preparedSlices.map((s) => s.embeddingText),
            { isQuery: false },
          );
          resolvedEmbeddingModelId = embRes.modelId;
          embeddingSpaceId = embRes.embeddingSpaceId ?? embRes.modelId;
          sliceEmbeddings = preparedSlices.map((_, idx) => {
            const rawVec = embRes.vectors[idx];
            if (!rawVec || rawVec.length === 0) return null;
            const normalized = normalizeEmbeddingTo768(rawVec);
            if (!normalized.some((value) => value !== 0)) return null;
            embeddedSliceCount += 1;
            return normalized;
          });
        } catch {
          sliceEmbeddings = preparedSlices.map(() => null);
          resolvedEmbeddingModelId = null;
          embeddingSpaceId = null;
          embeddedSliceCount = 0;
        }
      }

      // 7. Persist binary blob if needed (outside transaction)
      let newlyWrittenBlobKey: string | null = null;
      let hasBlob = Boolean(
        (!hasFreshInlineUpload && !hasFreshTextNoteOnly && existingSource?.hasBlob) ||
          resolvedBlobKey,
      );
      let sizeBytes: number | null =
        buffer?.byteLength ??
        (hasFreshInlineUpload || hasFreshTextNoteOnly
          ? null
          : (existingSource?.sizeBytes ?? null));

      if (isBinary && buffer && (hasFreshInlineUpload || !resolvedBlobKey)) {
        ctx.emitStep?.(`Storing multimodal blob "${rawFilename}"…`);
        const stored = await ctx.blobStorage.putBlob({
          projectId: ctx.projectId,
          filename: rawFilename,
          mimeType: resolvedMimeType,
          buffer,
        });
        newlyWrittenBlobKey = stored.blobKey;
        resolvedBlobKey = stored.blobKey;
        sizeBytes = stored.sizeBytes;
        hasBlob = true;
      }

      // Check FK safety for `agent_skill_runs.provider_id` BEFORE opening DB transaction
      let fkSafeProviderId: string | null = null;
      if (usedProviderId) {
        const provRows = await ctx.db
          .select({ id: schema.providerProfiles.id })
          .from(schema.providerProfiles)
          .where(eq(schema.providerProfiles.id, usedProviderId));
        fkSafeProviderId = provRows[0]?.id ?? null;
      }

      const candidateNewThemeItems: ProjectThemeItem[] = Array.from(themeBySlug.values())
        .filter((t) => t.isNew)
        .map((t) => ({
          id: t.id,
          slug: t.slug,
          label: t.label,
          takeaway: t.takeaway,
          description: t.description,
          origin: 'agent' as const,
        }));

      // 8. Atomic Stage 01 DB persistence (ZERO async network/LLM/FS calls inside transaction;
      //    ZERO writes to Stage 02/03 ontology or knowledge-graph tables!)
      const now = new Date();
      let finalSourceId = sourceId;
      let committedAnchors: ParsedAnchorDraft[] = anchors;
      let committedCreatedThemes: ProjectThemeItem[] = candidateNewThemeItems;
      let committedPreviousBlobKey: string | null = previousBlobKey;
      let committedPageUpdate!: PageUpdateNotice;
      let committedAssistantMessage!: AgentMessage;

      try {
        await ctx.db.transaction(async (tx) => {
          // Serialize concurrent multimodal-slicer transactions across both PGlite and PostgreSQL
          await tx.execute(
            sql`LOCK TABLE sources, source_anchors, data_slices, project_themes IN SHARE ROW EXCLUSIVE MODE`,
          );

          const [
            liveProjectRows,
            liveGlobalSources,
            liveGlobalAnchors,
            liveGlobalSlices,
            liveProjectThemes,
          ] = await Promise.all([
            tx
              .select()
              .from(schema.projects)
              .where(eq(schema.projects.id, ctx.projectId)),
            tx
              .select({
                id: schema.sources.id,
                projectId: schema.sources.projectId,
                sortOrder: schema.sources.sortOrder,
                blobKey: schema.sources.blobKey,
                hasBlob: schema.sources.hasBlob,
                sizeBytes: schema.sources.sizeBytes,
                mediaUrl: schema.sources.mediaUrl,
                imageUrl: schema.sources.imageUrl,
              })
              .from(schema.sources),
            tx
              .select({
                id: schema.sourceAnchors.id,
                projectId: schema.sourceAnchors.projectId,
                sourceId: schema.sourceAnchors.sourceId,
              })
              .from(schema.sourceAnchors),
            tx
              .select({
                id: schema.dataSlices.id,
                projectId: schema.dataSlices.projectId,
                sourceId: schema.dataSlices.sourceId,
                sortOrder: schema.dataSlices.sortOrder,
              })
              .from(schema.dataSlices),
            tx
              .select({
                id: schema.projectThemes.id,
                slug: schema.projectThemes.slug,
                sortOrder: schema.projectThemes.sortOrder,
              })
              .from(schema.projectThemes)
              .where(eq(schema.projectThemes.projectId, ctx.projectId)),
          ]);

          const liveProject = liveProjectRows[0];
          if (!liveProject) {
            throw new ProjectNotFoundError(ctx.projectId);
          }

          // Re-verify cross-project requestedSourceId & resolve live existing source inside tx
          let liveExistingSource: (typeof liveGlobalSources)[number] | undefined;
          const liveSourceIds = new Set(liveGlobalSources.map((s) => s.id));

          if (requestedSourceId) {
            const liveOwner = liveGlobalSources.find((s) => s.id === requestedSourceId);
            if (liveOwner && liveOwner.projectId !== ctx.projectId) {
              throw new Error(
                `Source ID "${requestedSourceId}" already exists in another project ("${liveOwner.projectId}").`,
              );
            }
            liveExistingSource = liveOwner;
            finalSourceId = requestedSourceId;
            liveSourceIds.add(finalSourceId);
          } else if (existingSource) {
            liveExistingSource = liveGlobalSources.find(
              (s) => s.id === existingSource.id && s.projectId === ctx.projectId,
            );
            finalSourceId = existingSource.id;
            liveSourceIds.add(finalSourceId);
          } else if (liveSourceIds.has(sourceId)) {
            const liveProjSourceCount = liveGlobalSources.filter(
              (s) => s.projectId === ctx.projectId,
            ).length;
            finalSourceId = allocateNextSourceId(
              liveSourceIds,
              Math.max(liveProjSourceCount + 1, maxNumericIdSuffix(liveSourceIds, 'SRC-') + 1),
            );
          } else {
            finalSourceId = sourceId;
            liveSourceIds.add(finalSourceId);
          }

          committedPreviousBlobKey = liveExistingSource?.blobKey ?? previousBlobKey;

          const committedHasBlob = Boolean(
            (!hasFreshInlineUpload && !hasFreshTextNoteOnly && liveExistingSource?.hasBlob) ||
              resolvedBlobKey,
          );
          const committedSizeBytes: number | null =
            buffer?.byteLength ??
            (hasFreshInlineUpload || hasFreshTextNoteOnly
              ? null
              : (liveExistingSource?.sizeBytes ?? sizeBytes));
          const committedMediaUrl = committedHasBlob
            ? `/api/projects/${encodeURIComponent(ctx.projectId)}/sources/${encodeURIComponent(finalSourceId)}/media`
            : hasFreshInlineUpload || hasFreshTextNoteOnly
              ? null
              : (liveExistingSource?.mediaUrl ?? null);
          const committedImageUrl =
            modality === 'image'
              ? (committedMediaUrl ??
                  (hasFreshInlineUpload || hasFreshTextNoteOnly
                    ? null
                    : (liveExistingSource?.imageUrl ?? null)))
              : null;

          // Remap `${sourceId}-...` prefixes when auto-allocated sourceId changed & re-deduplicate against live anchors
          const liveAnchorIds = new Set(
            liveGlobalAnchors
              .filter((a) => !(a.projectId === ctx.projectId && a.sourceId === finalSourceId))
              .map((a) => a.id),
          );
          const anchorIdRemap = new Map<string, string>();

          committedAnchors = anchors.map((anc, idx) => {
            const oldId = anc.id;
            let nextId = oldId;
            if (finalSourceId !== sourceId && nextId.startsWith(`${sourceId}-`)) {
              nextId = `${finalSourceId}-${nextId.slice(sourceId.length + 1)}`;
            }
            if (liveAnchorIds.has(nextId)) {
              let suffix = idx + 1;
              while (liveAnchorIds.has(`${finalSourceId}-anc-${String(suffix).padStart(2, '0')}`)) {
                suffix += 1;
              }
              nextId = `${finalSourceId}-anc-${String(suffix).padStart(2, '0')}`;
            }
            liveAnchorIds.add(nextId);
            if (nextId !== oldId) {
              anchorIdRemap.set(oldId, nextId);
            }
            return {
              ...anc,
              id: nextId,
            };
          });

          // Apply anchorIdRemap and re-allocate any colliding slice IDs against live global data_slices
          const liveSliceIds = new Set(
            liveGlobalSlices
              .filter((s) => !(s.projectId === ctx.projectId && s.sourceId === finalSourceId))
              .map((s) => s.id),
          );
          const liveProjSliceCount = liveGlobalSlices.filter(
            (s) => s.projectId === ctx.projectId && s.sourceId !== finalSourceId,
          ).length;
          let liveNextSliceCounter = Math.max(
            liveProjSliceCount + 1,
            maxNumericIdSuffix(liveSliceIds, 'SLC-') + 1,
          );

          const committedSlices: PreparedSliceRecord[] = preparedSlices.map((sl) => {
            const remappedAnchorId = anchorIdRemap.get(sl.anchorId) ?? sl.anchorId;
            const remappedRegionId = sl.regionId
              ? (anchorIdRemap.get(sl.regionId) ?? sl.regionId)
              : null;
            const remappedKeyframeId = sl.keyframeId
              ? (anchorIdRemap.get(sl.keyframeId) ?? sl.keyframeId)
              : null;

            let finalSliceId = sl.id;
            if (liveSliceIds.has(finalSliceId)) {
              finalSliceId = allocateNextSliceId(liveSliceIds, liveNextSliceCounter++);
            } else {
              liveSliceIds.add(finalSliceId);
            }

            return {
              ...sl,
              id: finalSliceId,
              anchorId: remappedAnchorId,
              regionId: remappedRegionId,
              keyframeId: remappedKeyframeId,
            };
          });

          const liveThemeSlugs = new Set(liveProjectThemes.map((t) => t.slug));
          committedCreatedThemes = candidateNewThemeItems.filter(
            (t) => !liveThemeSlugs.has(t.slug),
          );

          const liveNextSourceSort =
            liveGlobalSources
              .filter((s) => s.projectId === ctx.projectId)
              .reduce((m, s) => Math.max(m, s.sortOrder), -1) + 1;
          const liveBaseSliceSortOrder =
            liveGlobalSlices
              .filter((s) => s.projectId === ctx.projectId && s.sourceId !== finalSourceId)
              .reduce((m, s) => Math.max(m, s.sortOrder), -1) + 1;
          const liveBaseThemeSortOrder =
            liveProjectThemes.reduce((m, t) => Math.max(m, t.sortOrder), -1) + 1;

          committedPageUpdate = {
            stage: 'sources',
            summary: `Ingested "${rawTitle}" into ${committedSlices.length} Stage 01 slice${committedSlices.length === 1 ? '' : 's'} (${committedAnchors.length} anchors${committedCreatedThemes.length > 0 ? `, +${committedCreatedThemes.length} new theme${committedCreatedThemes.length === 1 ? '' : 's'}` : ''})`,
          };

          committedAssistantMessage = {
            id: `MSG-SLICE-${crypto.randomBytes(6).toString('hex')}`,
            role: 'agent',
            timestamp: formatHHMM(),
            stage: 'sources',
            text: [
              `Parsed **${rawTitle}** (\`${modality}\`) into **${committedAnchors.length}** granular anchors and **${committedSlices.length}** grounded Stage 01 slices.`,
              committedCreatedThemes.length > 0
                ? `Added dynamic project theme${committedCreatedThemes.length === 1 ? '' : 's'}: ${committedCreatedThemes.map((t) => `**${t.label}** (\`${t.slug}\`)`).join(', ')}.`
                : 'Aligned slices with existing project themes.',
              'Curate-First gate active: Stage 02 ontology induction and Knowledge Graph extraction remain untouched until you review scope and trigger lens generation.',
            ].join(' '),
            actions: [
              {
                id: `act-inspect-${finalSourceId}`,
                label: `Inspect ${rawTitle}`,
                actionType: 'inspect_source',
                payload: finalSourceId,
              },
              {
                id: 'act-goto-ontology',
                label: 'Review Stage 02 Ontology Gate',
                actionType: 'goto_stage',
                payload: 'ontology',
              },
            ],
            pageUpdate: committedPageUpdate,
          };

          if (liveExistingSource) {
            await tx
              .update(schema.sources)
              .set({
                title: rawTitle,
                filename: rawFilename,
                modality,
                mimeType: resolvedMimeType,
                blobKey: resolvedBlobKey,
                hasBlob: committedHasBlob,
                sizeBytes: committedSizeBytes,
                mediaUrl: committedMediaUrl,
                imageUrl: committedImageUrl,
                included: true,
                isStagedPreset: false,
                meta: parseResult.meta,
                summary: parseResult.summary,
                dateRecorded: parseResult.dateRecorded,
                durationSec: parseResult.durationSec,
                waveformJson: parseResult.waveform,
                ingestStatus: 'ready',
                ingestError: null,
                updatedAt: now,
              })
              .where(
                and(
                  eq(schema.sources.projectId, ctx.projectId),
                  eq(schema.sources.id, finalSourceId),
                ),
              );

            await tx
              .delete(schema.dataSlices)
              .where(
                and(
                  eq(schema.dataSlices.projectId, ctx.projectId),
                  eq(schema.dataSlices.sourceId, finalSourceId),
                ),
              );
            await tx
              .delete(schema.sourceAnchors)
              .where(
                and(
                  eq(schema.sourceAnchors.projectId, ctx.projectId),
                  eq(schema.sourceAnchors.sourceId, finalSourceId),
                ),
              );
          } else {
            await tx.insert(schema.sources).values({
              id: finalSourceId,
              projectId: ctx.projectId,
              title: rawTitle,
              filename: rawFilename,
              modality,
              mimeType: resolvedMimeType,
              blobKey: resolvedBlobKey,
              hasBlob: committedHasBlob,
              sizeBytes: committedSizeBytes,
              mediaUrl: committedMediaUrl,
              imageUrl: committedImageUrl,
              included: true,
              isStagedPreset: false,
              presetId: null,
              meta: parseResult.meta,
              summary: parseResult.summary,
              dateRecorded: parseResult.dateRecorded,
              durationSec: parseResult.durationSec,
              waveformJson: parseResult.waveform,
              ingestStatus: 'ready',
              ingestError: null,
              sortOrder: liveNextSourceSort,
              createdAt: now,
              updatedAt: now,
            });
          }

          if (committedAnchors.length > 0) {
            await tx.insert(schema.sourceAnchors).values(
              committedAnchors.map((anc) => ({
                id: anc.id,
                projectId: ctx.projectId,
                sourceId: finalSourceId,
                anchorKind: anc.anchorKind,
                pageNo: anc.pageNo,
                locator: sanitizePgText(anc.locator),
                startSec: anc.startSec,
                endSec: anc.endSec,
                bboxJson: anc.bboxJson,
                speaker: anc.speaker ? sanitizePgText(anc.speaker) : null,
                rawText: sanitizePgText(anc.rawText),
                structuredPayloadJson: anc.structuredPayloadJson
                  ? JSON.parse(sanitizePgText(JSON.stringify(anc.structuredPayloadJson)))
                  : null,
                sortOrder: anc.sortOrder,
                createdAt: now,
              })),
            );
          }

          for (let i = 0; i < committedCreatedThemes.length; i++) {
            const theme = committedCreatedThemes[i]!;
            await tx
              .insert(schema.projectThemes)
              .values({
                id: theme.id,
                projectId: ctx.projectId,
                slug: theme.slug,
                label: theme.label,
                takeaway: theme.takeaway,
                description: theme.description,
                origin: 'agent',
                sortOrder: liveBaseThemeSortOrder + i,
                createdAt: now,
                updatedAt: now,
              })
              .onConflictDoNothing({
                target: [schema.projectThemes.projectId, schema.projectThemes.slug],
              });
          }

          if (committedSlices.length > 0) {
            await tx.insert(schema.dataSlices).values(
              committedSlices.map((sl, idx) => ({
                id: sl.id,
                projectId: ctx.projectId,
                sourceId: finalSourceId,
                anchorId: sl.anchorId,
                method: sl.method,
                locator: sl.locator,
                headline: sl.headline,
                summary: sl.summary,
                fieldsJson: sl.fields,
                signals: sl.signals,
                themeIds: sl.themeSlugs,
                epistemicBoundary: sl.epistemicBoundary,
                rawQuote: sl.rawQuote,
                highlightSpan: sl.highlightSpan,
                audioRangeJson: sl.audioRangeJson,
                videoRangeJson: sl.videoRangeJson,
                regionId: sl.regionId,
                keyframeId: sl.keyframeId,
                focused: true,
                isStagedPreset: false,
                presetId: null,
                embedding: sliceEmbeddings[idx] ?? null,
                embeddingSpaceId: sliceEmbeddings[idx] ? embeddingSpaceId : null,
                sortOrder: liveBaseSliceSortOrder + idx,
                createdAt: now,
                updatedAt: now,
              })),
            );
          }

          const prevUi =
            liveProject.uiStateJson && typeof liveProject.uiStateJson === 'object'
              ? { ...liveProject.uiStateJson }
              : {};

          await tx
            .update(schema.projects)
            .set({
              ...(resolvedEmbeddingModelId && embeddedSliceCount > 0
                ? { embeddingModelId: resolvedEmbeddingModelId }
                : {}),
              uiStateJson: {
                ...prevUi,
                sourcesSubPage: modality,
                sourceFilterId: null,
                curateModalityFilter: null,
                curateContentCategoryFilter: null,
                curateSignalFilterId: null,
                activeSliceTheme: 'all',
                activeThemeSlug: 'all',
                highlightedSliceId: committedSlices[0]?.id ?? null,
                addSourceModalOpen: false,
                notice: committedPageUpdate.summary,
                seq: (typeof prevUi.seq === 'number' ? prevUi.seq : 1) + 1,
              },
              updatedAt: now,
            })
            .where(eq(schema.projects.id, ctx.projectId));

          let persistedMsgId: string | null = null;
          if (input.persistMessage) {
            const msgSortRes = await tx
              .select({
                maxSort: sql<number>`COALESCE(MAX(${schema.agentMessages.sortOrder}), -1)`,
              })
              .from(schema.agentMessages)
              .where(eq(schema.agentMessages.projectId, ctx.projectId));
            const nextMsgSort = Number(msgSortRes[0]?.maxSort ?? -1) + 1;

            await tx.insert(schema.agentMessages).values({
              id: committedAssistantMessage.id,
              projectId: ctx.projectId,
              role: 'agent',
              timestamp: committedAssistantMessage.timestamp,
              stage: 'sources',
              text: committedAssistantMessage.text,
              actionsJson: committedAssistantMessage.actions ?? null,
              pageUpdateJson: committedPageUpdate,
              artifactId: null,
              artifactSnapshotJson: null,
              artifactMarkdown: null,
              modelSetupCard: false,
              sortOrder: nextMsgSort,
              createdAt: now,
            });
            persistedMsgId = committedAssistantMessage.id;
          }

          await tx.insert(schema.agentSkillRuns).values({
            id: `run-slicer-${crypto.randomUUID()}`,
            projectId: ctx.projectId,
            messageId: persistedMsgId,
            skillName: 'multimodal-slicer',
            slot: 'multimodal_ingest',
            providerId: fkSafeProviderId,
            modelId: usedModelId,
            stage: 'sources',
            status: 'succeeded',
            inputSummaryJson: {
              sourceId: finalSourceId,
              title: rawTitle,
              filename: rawFilename,
              modality,
              mimeType: resolvedMimeType,
              isBinary,
              hasBlob: committedHasBlob,
            },
            outputSummaryJson: {
              sourceId: finalSourceId,
              parserId: parseResult.parserId,
              parserProvenance:
                parseResult.provenance ??
                (typeof committedAnchors[0]?.structuredPayloadJson?.parserProvenance === 'string'
                  ? committedAnchors[0].structuredPayloadJson.parserProvenance
                  : null),
              ...(parseResult.parserMode !== undefined
                ? { parserMode: parseResult.parserMode }
                : {}),
              ...(parseResult.accelerator !== undefined
                ? { accelerator: parseResult.accelerator }
                : {}),
              ...(parseResult.elapsedMs !== undefined
                ? { parserElapsedMs: parseResult.elapsedMs }
                : {}),
              ...(parseResult.fallbackUsed !== undefined
                ? { fallbackUsed: parseResult.fallbackUsed }
                : {}),
              ...(parseResult.fallbackOccurred !== undefined ||
              parseResult.fallbackUsed !== undefined
                ? {
                    fallbackOccurred:
                      parseResult.fallbackOccurred ?? parseResult.fallbackUsed,
                  }
                : {}),
              ...(parseResult.fallbackReason !== undefined
                ? { fallbackReason: parseResult.fallbackReason }
                : {}),
              ...(parseResult.attemptedChain !== undefined
                ? { attemptedChain: parseResult.attemptedChain }
                : {}),
              ...(parseResult.actualParserSource !== undefined ||
              parseResult.parserMode !== undefined
                ? {
                    actualParserSource:
                      parseResult.actualParserSource ?? parseResult.parserMode,
                  }
                : {}),
              rawProviderId: usedProviderId,
              anchorCount: committedAnchors.length,
              sliceCount: committedSlices.length,
              createdThemeSlugs: committedCreatedThemes.map((t) => t.slug),
              embeddedSliceCount,
            },
            errorMessage: null,
            latencyMs: Math.max(1, Date.now() - startMs),
            startedAt,
            completedAt: new Date(),
          });
        });
      } catch (txErr) {
        if (newlyWrittenBlobKey) {
          await cleanupBlobBestEffort(ctx.blobStorage, ctx.projectId, newlyWrittenBlobKey);
        }
        throw txErr;
      }

      if (committedPreviousBlobKey && committedPreviousBlobKey !== resolvedBlobKey) {
        const remainingRefs = await ctx.db
          .select({ id: schema.sources.id })
          .from(schema.sources)
          .where(
            and(
              eq(schema.sources.projectId, ctx.projectId),
              eq(schema.sources.blobKey, committedPreviousBlobKey),
            ),
          );
        if (remainingRefs.length === 0) {
          await cleanupBlobBestEffort(
            ctx.blobStorage,
            ctx.projectId,
            committedPreviousBlobKey,
          );
        }
      }

      // 9. Hydrate canonical StudioState outside transaction
      const workspace = await hydrateWorkspaceState(ctx.db, ctx.projectId);
      const hydratedSource = workspace.sources.find((s) => s.id === finalSourceId);
      if (!hydratedSource) {
        throw new Error(`Failed to hydrate persisted source "${finalSourceId}".`);
      }
      const hydratedSlices = workspace.slices.filter((sl) => sl.sourceId === finalSourceId);

      return {
        source: hydratedSource,
        slices: hydratedSlices,
        createdThemes: committedCreatedThemes,
        anchorCount: committedAnchors.length,
        embeddedSliceCount,
        pageUpdate: committedPageUpdate,
        assistantMessage: committedAssistantMessage,
        workspace,
      };
    },
  };
}

export const multimodalSlicerSkill: SkillModule<
  MultimodalSlicerInput,
  MultimodalSlicerOutput
> = createMultimodalSlicerSkill();

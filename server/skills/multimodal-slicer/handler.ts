import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { AgentMessage, PageUpdateNotice, ProjectThemeItem, SourceAnchorKind, SourceModality } from '../../../src/domain/data';
import { case04TemplateId } from '../../../src/domain/case04Ids';
import * as schema from '../../db/schema';
import {
  DuplicateSourceError,
  SourceTargetConflictError,
  computeBufferSha256,
  isBlobReferencedAnywhere,
} from '../../db/sourceLifecycle';
import { ProjectNotFoundError, hydrateWorkspaceState, insertInChunks } from '../../db/workspaceHydrator';
import {
  createDefaultModalityParser, formatTimeRangeLocator, inferSourceModality, isBinaryMediaInput,
  type ModalityParseResult, type ModalityParserAdapter, type ParsedAnchorDraft,
} from '../../parsers/modalityParser';
import { redactParserSecrets } from '../../parsers/ppStructureV3Parser';
import { resolveSkillMarkdownPath } from '../../runtimePaths';
import { formatHHMM, maxNumericIdSuffix, persistAgentMessage, recordSkillRun } from '../shared';
import { ModelNotConfiguredError, loadSkillMarkdown, normalizeEmbeddingTo768, type SkillExecutionContext, type SkillModule } from '../types';
import {
  LlmSliceSynthesisSchema, MultimodalSlicerInputSchema, MultimodalSlicerOutputSchema,
  type LlmSliceSynthesisPayload, type MultimodalSlicerInput, type MultimodalSlicerOutput,
} from './schema';

const SKILL_MD_PATH = resolveSkillMarkdownPath('multimodal-slicer', import.meta.url);
const SLOW_CLI_KINDS = new Set(['codex_cli', 'antigravity_acp', 'pi_cli', 'claude_cli', 'dsh_cli']);
const EXT_MIME_MAP: Record<string, string> = {
  '.pdf': 'application/pdf', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.md': 'text/markdown; charset=utf-8', '.markdown': 'text/markdown; charset=utf-8',
};
const PP_METHOD_MAP: Partial<Record<SourceAnchorKind, string>> = {
  table: 'PP-TableMagic', formula: 'PP-FormulaNet', figure: 'PP-Chart2Table / Figure', footnote: 'PP-DocLayout Footnote', speaker_turn: 'Speaker Turn',
};
const OCR_METHOD_MAP: Partial<Record<SourceAnchorKind, string>> = {
  table: 'OCR Table', formula: 'OCR Formula', figure: 'OCR Figure', footnote: 'OCR Footnote', speaker_turn: 'Speaker Turn',
};
const THEME_HINTS: Record<string, RegExp> = {
  contradiction: /contradict|mismatch|closed|unlit|dark|conflict|discrepanc/,
  mobility: /detour|pedestrian|walk|footfall|alley|route|avoid|resident/,
  hardware: /relay|lamp|lux|cabinet|oxid|voltage|breaker|circuit|meter|buzz/,
};
const PARSER_OPT_KEYS = ['parserMode', 'accelerator', 'elapsedMs', 'fallbackUsed', 'fallbackOccurred', 'fallbackReason', 'attemptedChain', 'actualParserSource'] as const;

export interface CreateMultimodalSlicerOptions {
  parser?: ModalityParserAdapter;
  batchTimeoutMs?: number;
}

interface SynthesisRunStats {
  batchSize: number;
  batchesTotal: number;
  batchesFailed: number;
  batchesRetried: number;
  llmSliceCount: number;
  backfilledSliceCount: number;
  circuitOpen: boolean;
  failureReasons: string[];
}

type ThemeRow = typeof schema.projectThemes.$inferSelect;
type ThemeEntry = { id: string; slug: string; label: string; takeaway: string; description: string; origin: 'seed' | 'agent' | 'user'; isNew: boolean };
interface PreparedSliceRecord {
  id: string; anchorId: string; method: string; locator: string; headline: string; summary: string;
  fields: Array<{ label: string; value: string }>; signals: string[]; themeSlugs: string[];
  epistemicBoundary: string; rawQuote: string | null; highlightSpan: string | null;
  audioRangeJson: [number, number] | null; videoRangeJson: [number, number] | null;
  regionId: string | null; keyframeId: string | null; embeddingText: string;
}

const sanitizeSlicerText = (raw: string): string =>
  (raw ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');

const normalizeThemeSlug = (raw: string): string => {
  const slug = (raw ?? '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);
  return !slug || slug === 'all' ? '' : slug;
};

const humanizeSlug = (slug: string): string => slug.split('-').filter(Boolean).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');

const maxIdSuffix = (ids: Iterable<string>, prefix: string): number => maxNumericIdSuffix(Array.from(ids, case04TemplateId), prefix);

function allocatePrefixedId(existingIds: Set<string>, prefix: string, startNum: number): string {
  let n = Math.max(1, startNum);
  while (existingIds.has(`${prefix}${String(n).padStart(2, '0')}`)) n += 1;
  const id = `${prefix}${String(n).padStart(2, '0')}`;
  existingIds.add(id);
  return id;
}

async function allocateMonotonicSourceId(
  tx: SkillExecutionContext['db'],
  liveSourceIds: Set<string>,
): Promise<string> {
  await tx.execute(sql`CREATE SEQUENCE IF NOT EXISTS fieldnotes_source_id_seq START WITH 1`);
  const maxExisting = maxIdSuffix(liveSourceIds, 'SRC-');
  const seqRes = await tx.execute(sql`SELECT nextval('fieldnotes_source_id_seq')::bigint AS val`);
  const seqRow = (seqRes.rows as Array<{ val?: string | number }> | undefined)?.[0];
  let nextNum = Number(seqRow?.val ?? 1);
  if (!Number.isFinite(nextNum) || nextNum <= maxExisting) {
    nextNum = maxExisting + 1;
    await tx.execute(sql`SELECT setval('fieldnotes_source_id_seq', ${nextNum}, true)`);
  }
  let candidate = `SRC-${String(nextNum).padStart(2, '0')}`;
  while (liveSourceIds.has(candidate)) {
    nextNum += 1;
    await tx.execute(sql`SELECT setval('fieldnotes_source_id_seq', ${nextNum}, true)`);
    candidate = `SRC-${String(nextNum).padStart(2, '0')}`;
  }
  liveSourceIds.add(candidate);
  return candidate;
}

function dedupeAnchorId(candidate: string, sourceId: string, usedIds: Set<string>, fallbackIdx: number): string {
  let nextId = candidate;
  if (usedIds.has(nextId)) {
    let suffix = fallbackIdx + 1;
    while (usedIds.has(`${sourceId}-anc-${String(suffix).padStart(2, '0')}`)) suffix += 1;
    nextId = `${sourceId}-anc-${String(suffix).padStart(2, '0')}`;
  }
  usedIds.add(nextId);
  return nextId;
}

function defaultMethodForAnchor(modality: SourceModality, kind: SourceAnchorKind, parserId?: string): string {
  if (modality === 'audio') return kind === 'audio_event' ? 'ASR + Acoustic' : 'ASR + Audio';
  if (modality === 'image') return 'Vision Crop';
  if (modality === 'video') return kind === 'video_keyframe' ? 'Video Keyframe' : 'Video Motion';
  const isPP = parserId === 'pp-structure-v3';
  return (isPP ? PP_METHOD_MAP[kind] : OCR_METHOD_MAP[kind]) ?? (isPP ? 'PP-DocBlockLayout' : 'Field Record');
}

function defaultFilenameForNote(title: string, modality: SourceModality): string {
  const stem = title.trim().replace(/[^A-Za-z0-9\u4E00-\u9FFF_-]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'Field_Note';
  return modality === 'document' ? `${stem}.md` : `${stem}.txt`;
}

function detectBufferMimeType(buf: Buffer | undefined, hintFilename?: string | null, hintModality?: SourceModality | null): string {
  if (!buf || buf.byteLength < 4) return '';
  const asc4 = (s: number, e: number) => buf.subarray(s, e).toString('ascii');
  if (buf.byteLength >= 5 && asc4(0, 5) === '%PDF-') return 'application/pdf';
  if (buf.byteLength >= 12 && asc4(0, 4) === 'RIFF' && asc4(8, 12) === 'WAVE') return 'audio/wav';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (asc4(0, 4) === 'OggS') return 'audio/ogg';
  if (asc4(0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (buf.byteLength >= 8 && asc4(4, 8) === 'ftyp') {
    return hintModality === 'audio' || (hintFilename ?? '').toLowerCase().endsWith('.m4a') ? 'audio/mp4' : 'video/mp4';
  }
  return '';
}

function inferDefaultMimeType(filename: string, modality: SourceModality, hasBinary: boolean): string {
  const lower = filename.toLowerCase();
  for (const [ext, mime] of Object.entries(EXT_MIME_MAP)) if (lower.endsWith(ext)) return mime;
  if (!hasBinary) return 'text/plain; charset=utf-8';
  return modality === 'audio' ? 'audio/wav' : modality === 'image' ? 'image/png' : modality === 'video' ? 'video/mp4' : 'application/pdf';
}

function extractHeuristicSignals(text: string, title: string, existingSignals: ReadonlyArray<string>): string[] {
  const combined = `${title} ${text}`;
  const lower = combined.toLowerCase();
  const signals: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string): boolean => {
    const clean = raw.replace(/\s+/g, ' ').trim().slice(0, 42);
    const key = clean.toLowerCase();
    if (clean.length >= 2 && !seen.has(key)) {
      seen.add(key);
      signals.push(clean);
    }
    return signals.length >= 4;
  };
  for (const sig of existingSignals) if (sig.length >= 3 && lower.includes(sig.toLowerCase()) && add(sig)) return signals;
  const regexes: Array<[RegExp, string]> = [
    [/\b(?:[A-Z][a-zA-Z]+)\s*(?:#|[A-Z]-)?\d{1,4}[A-Za-z]?\b/g, combined],
    [/\b\d+(?:\.\d+)?\s*(?:lux|lx|hz|db|kv|v|a|ma|sec|min|m|cm|%)\b/gi, combined],
    [/\b[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,}){1,2}\b/g, text],
  ];
  for (const [re, target] of regexes) for (let m = re.exec(target); m; m = re.exec(target)) if (add(m[0])) return signals;
  if (!signals.length) add(title.replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ').trim() || 'Field Observation');
  return signals.slice(0, 4);
}

function extractCleanLeadSentence(cleanText: string): string {
  if (!cleanText) return '';
  const safe = cleanText
    .replace(/\b(Fig|Figs|Tab|Eq|Eqs|Sec|Secs|No|Nos|Vol|pp|Dr|Prof|Mr|Ms|Mrs|St|al|vs|etc|e\.g|i\.e)\.\s+/gi, '$1.\u00A0')
    .replace(/\b([A-Z])\.\s+/g, '$1.\u00A0');
  for (const part of safe.split(/(?<=[.!?。！？])\s+/).map((p) => p.replace(/\u00A0/g, ' ').trim()).filter(Boolean)) {
    if (/[\u4E00-\u9FFF]/.test(part) ? part.length >= 6 : part.length >= 16) return part;
  }
  return cleanText;
}

function sanitizeSliceHeadline(p: { candidate: string; cleanText: string; locator: string; sourceTitle: string; idx: number }): string {
  const isStub = (s: string) => !s || /^(?:[A-Z]\.\s*){1,4}$/.test(s) || (/[\u4E00-\u9FFF]/.test(s) ? s.length < 4 : s.length < 10);
  const trimmed = p.candidate.replace(/\s+/g, ' ').trim();
  let chosen = isStub(trimmed) ? extractCleanLeadSentence(p.cleanText).slice(0, 80).trim() : trimmed;
  const sec = p.locator.split('·').slice(1).join('·').replace(/\s*\(§\d+\)\s*$/, '').trim();
  if (/^[a-z,;)\]]/.test(chosen)) {
    const tail = chosen.replace(/^[,;)\]\s]+/, '').trim();
    const cap = tail ? `${tail[0]!.toUpperCase()}${tail.slice(1)}` : '';
    chosen = sec && cap ? `${sec}: ${cap}`.slice(0, 82) : cap || chosen;
  }
  if (!chosen || /^(?:[A-Z]\.\s*){1,4}$/.test(chosen) || (!/[\u4E00-\u9FFF]/.test(chosen) && chosen.length < 10)) {
    return sec ? `${sec} (${p.locator.split('·')[0]!.trim()})` : `${p.sourceTitle} · ${p.locator || `Slice ${p.idx + 1}`}`;
  }
  return chosen;
}

function buildDeterministicSliceSynthesis(params: {
  sourceTitle: string; modality: SourceModality; anchors: ParsedAnchorDraft[];
  existingThemes: ThemeRow[]; existingSignals: string[]; parserId?: string;
}): LlmSliceSynthesisPayload {
  const { sourceTitle, modality, anchors, existingThemes, existingSignals, parserId } = params;
  const keyframes = modality === 'video' ? anchors.filter((a) => a.anchorKind === 'video_keyframe') : [];
  const activeAnchors = keyframes.length > 0 ? keyframes : anchors;
  const newThemes: LlmSliceSynthesisPayload['newThemes'] = [];
  const knownSlugs = new Set(existingThemes.map((t) => t.slug));

  const fallbackTheme = (): string => {
    const base = sourceTitle.replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ').trim();
    const slug = normalizeThemeSlug(base) || 'field-observations';
    if (!knownSlugs.has(slug) && !newThemes.some((t) => t.slug === slug)) {
      newThemes.push({
        slug, label: base ? base.slice(0, 44) : 'Field Observations',
        takeaway: `Empirical observations and measurements grounded in ${sourceTitle}.`,
        description: `Auto-clustered Stage 01 theme capturing evidence slices extracted from ${sourceTitle}.`,
      });
    }
    return slug;
  };

  const slices = activeAnchors.map((anc, idx) => {
    const lowerText = `${sourceTitle} ${anc.rawText}`.toLowerCase();
    const matchedSlugs = existingThemes
      .filter((t) =>
        lowerText.includes(t.slug.toLowerCase()) || lowerText.includes(t.label.toLowerCase()) ||
        t.slug.split('-').some((w) => w.length >= 4 && lowerText.includes(w)) ||
        t.label.toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/).some((w) => w.length >= 4 && lowerText.includes(w)) || Boolean(THEME_HINTS[t.slug]?.test(lowerText)))
      .map((t) => t.slug);
    const themeSlugs = Array.from(new Set(matchedSlugs.length ? matchedSlugs : [fallbackTheme()])).slice(0, 2);

    const cleanText = anc.rawText.replace(/\s+/g, ' ').trim();
    const first = extractCleanLeadSentence(cleanText);
    const latex = typeof anc.structuredPayloadJson?.latex === 'string' ? anc.structuredPayloadJson.latex : cleanText;
    const figCap = typeof anc.structuredPayloadJson?.figureCaption === 'string' ? anc.structuredPayloadJson.figureCaption : first;
    const rawCandidate =
      anc.anchorKind === 'table' ? first.slice(0, 84) || `${sourceTitle} · Structured Table (${anc.locator})`
      : anc.anchorKind === 'formula' ? `${anc.locator} · ${latex.slice(0, 64)}`
      : anc.anchorKind === 'figure' ? figCap.slice(0, 84) || `${sourceTitle} · Visual Figure (${anc.locator})`
      : anc.speaker ? `${anc.speaker}: ${first.slice(0, 68)}`
      : first.slice(0, 78) || `${sourceTitle} · Slice ${idx + 1}`;
    const headline = sanitizeSliceHeadline({ candidate: rawCandidate, cleanText, locator: anc.locator, sourceTitle, idx });
    const rawQuote = cleanText.slice(0, 1200) || null;
    let highlightSpan: string | null = null;
    if (rawQuote) {
      if (first.length >= 16 && first.length <= 120 && rawQuote.startsWith(first)) highlightSpan = first;
      else if (rawQuote.length <= 84) highlightSpan = rawQuote;
      else {
        const rough = rawQuote.slice(0, 84);
        const sp = rough.lastIndexOf(' ');
        highlightSpan = sp >= 36 ? rough.slice(0, sp) : rough;
      }
    }
    return {
      anchorId: anc.id, method: defaultMethodForAnchor(modality, anc.anchorKind, parserId),
      headline, summary: cleanText.slice(0, 260) || headline,
      fields: [
        { label: 'Anchor Kind', value: anc.anchorKind }, { label: 'Locator', value: anc.locator },
        ...(anc.speaker ? [{ label: 'Speaker', value: anc.speaker }] : []),
        ...(anc.pageNo !== null ? [{ label: 'Page', value: String(anc.pageNo) }] : []),
      ],
      signals: extractHeuristicSignals(anc.rawText, sourceTitle, existingSignals), themeSlugs, epistemicBoundary:
        `Directly documents ${anc.anchorKind.replace(/_/g, ' ')} evidence at ${anc.locator} in "${sourceTitle}", `
        + 'but cannot establish systemic or cross-temporal causality without independent multi-source corroboration.',
      rawQuote, highlightSpan,
    };
  });
  return { newThemes, slices };
}

function copyParserMeta(parseResult: ModalityParseResult, target: Record<string, unknown>, mode: 'fill' | 'output'): void {
  const keys = mode === 'fill' ? ['parserMode', 'accelerator', 'elapsedMs', 'fallbackUsed', 'fallbackReason'] : ['parserMode', 'accelerator', 'fallbackUsed', 'fallbackReason', 'attemptedChain'];
  for (const k of keys) {
    const val = parseResult[k as keyof ModalityParseResult];
    if (val !== undefined && (mode === 'output' || target[k] === undefined)) target[k] = val;
  }
  if (mode === 'fill' && parseResult.attemptedChain !== undefined && target.attemptedChain === undefined) target.attemptedChain = [...parseResult.attemptedChain];
  if (mode === 'output' && parseResult.elapsedMs !== undefined) target.parserElapsedMs = parseResult.elapsedMs;
  const fallbackOccurred = target.fallbackOccurred ?? parseResult.fallbackOccurred ?? target.fallbackUsed ?? parseResult.fallbackUsed;
  if (fallbackOccurred !== undefined) target.fallbackOccurred = fallbackOccurred;
  const actualSource = target.actualParserSource
    ?? parseResult.actualParserSource
    ?? target.parserMode
    ?? parseResult.parserMode
    ?? (mode === 'fill' ? target.parserProvenance ?? parseResult.provenance : undefined);
  if (actualSource !== undefined) target.actualParserSource = actualSource;
}

function mergeAnchorMeta(base: ParsedAnchorDraft['structuredPayloadJson'], parseResult: ModalityParseResult): ParsedAnchorDraft['structuredPayloadJson'] {
  if (!PARSER_OPT_KEYS.some((k) => parseResult[k] !== undefined)) return base;
  const next: Record<string, unknown> = { ...(base ?? {}) };
  if (parseResult.provenance && !next.parserProvenance) next.parserProvenance = parseResult.provenance;
  copyParserMeta(parseResult, next, 'fill');
  return next as ParsedAnchorDraft['structuredPayloadJson'];
}

async function cleanupBlobBestEffort(blobStorage: SkillExecutionContext['blobStorage'], projectId: string, blobKey: string | null | undefined): Promise<void> {
  if (!blobKey) return;
  try {
    if (blobStorage.deleteBlob) return await blobStorage.deleteBlob(projectId, blobKey);
    if (blobStorage.mode !== 'local') return;
    const info = await blobStorage.getBlobStreamUrl(projectId, blobKey);
    if (info.kind === 'local_path') {
      await fsp.rm(info.absolutePath, { force: true }).catch(() => undefined);
      await fsp.rm(`${info.absolutePath}.meta.json`, { force: true }).catch(() => undefined);
    }
  } catch { /* preserve DB outcome */ }
}

function makeAbortError(message = 'Source ingestion cancelled by caller AbortSignal.', signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error && signal.reason.name === 'AbortError') return signal.reason;
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal?: AbortSignal, message?: string): void {
  if (signal?.aborted) throw makeAbortError(message, signal);
}

type BatchSettlement = 'pending' | 'succeeded' | 'failed';

function hasAdjacentFailureRun(states: ReadonlyArray<BatchSettlement>, runLength: number): boolean {
  let run = 0;
  for (let i = 0; i < states.length; i++) {
    if (states[i] === 'failed') {
      run += 1;
      if (run >= runLength) return true;
    } else {
      run = 0;
    }
  }
  return false;
}

/**
 * Concurrency pool with unsettled-failure backpressure:
 * Pauses dispatching new batches (without skipping any) whenever there are in-flight
 * batches AND either >= 3 failed batches exist after the latest succeeded batch OR
 * pre-first-success dispatches have reached `preFirstSuccessDispatchCap`.
 * Deadlock-free: wait condition requires `inFlightCount > 0 && !isCircuitOpen() && !signal?.aborted`,
 * and every settlement `finally` + caller `abort` wakes all waiters.
 */
async function runWithBackpressure<T>(opts: {
  items: ReadonlyArray<T>;
  concurrency: number;
  signal?: AbortSignal;
  isCircuitOpen: () => boolean;
  initialDispatched: number;
  states: ReadonlyArray<BatchSettlement>;
  preFirstSuccessDispatchCap: number;
  worker: (item: T, localIdx: number) => Promise<void>;
}): Promise<void> {
  const { items, concurrency, signal, isCircuitOpen, states, preFirstSuccessDispatchCap, worker } = opts;
  if (items.length === 0) return;

  let nextLocalIdx = 0;
  let dispatchedTotal = opts.initialDispatched;
  let inFlightCount = 0;
  const waiters: Array<() => void> = [];

  const notifyWaiters = () => {
    while (waiters.length > 0) {
      const wake = waiters.shift();
      wake?.();
    }
  };
  const onAbort = () => notifyWaiters();
  signal?.addEventListener('abort', onAbort, { once: true });

  const shouldPauseDispatch = (): boolean => {
    if (inFlightCount <= 0 || isCircuitOpen() || signal?.aborted) return false;
    let lastOkIdx = -1;
    for (let i = 0; i < states.length; i++) {
      if (states[i] === 'succeeded') lastOkIdx = i;
    }
    if (lastOkIdx === -1 && dispatchedTotal >= preFirstSuccessDispatchCap) return true;
    let failedAfterLastOk = 0;
    for (let i = lastOkIdx + 1; i < states.length; i++) {
      if (states[i] === 'failed') failedAfterLastOk += 1;
    }
    return failedAfterLastOk >= SLICER_CIRCUIT_BREAKER_THRESHOLD;
  };

  const waitForProgress = (): Promise<void> =>
    new Promise<void>((resolve) => {
      waiters.push(resolve);
    });

  const workerLoop = async () => {
    while (true) {
      while (shouldPauseDispatch()) {
        await waitForProgress();
      }
      if (signal?.aborted) {
        throw makeAbortError('Stage 01 slice synthesis cancelled by caller AbortSignal.', signal);
      }
      if (isCircuitOpen() || nextLocalIdx >= items.length) return;

      const localIdx = nextLocalIdx++;
      dispatchedTotal += 1;
      inFlightCount += 1;
      try {
        await worker(items[localIdx]!, localIdx);
      } finally {
        inFlightCount -= 1;
        notifyWaiters();
      }
    }
  };

  try {
    await Promise.all(
      Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, () => workerLoop()),
    );
  } finally {
    signal?.removeEventListener('abort', onAbort);
    notifyWaiters();
  }
}

const SLICER_BATCH_SIZE = 10;
const SLICER_CIRCUIT_BREAKER_THRESHOLD = 3;
const MAX_SYNTHESIS_FAILURE_REASONS = 5;

async function runBatchedLlmSynthesis(p: {
  ctx: SkillExecutionContext; slot: 'multimodal_ingest' | 'fast_extract'; isSlowCli: boolean; fastKind: string | null; isPPStructureDoc: boolean;
  projectTitle: string; sourceId: string; rawTitle: string; modality: SourceModality; summary: string;
  existingThemes: ThemeRow[]; distinctSignals: string[]; anchors: ParsedAnchorDraft[]; systemInstruction: string;
  batchTimeoutMs?: number;
}): Promise<{ payload: LlmSliceSynthesisPayload; providerId: string | null; modelId: string | null; stats: SynthesisRunStats }> {
  const { ctx, slot, isSlowCli, fastKind, isPPStructureDoc, anchors } = p;
  const signalsBlock = p.distinctSignals.length ? p.distinctSignals.slice(0, 40).join(', ') : '(No prior project signals yet.)';
  const batches: ParsedAnchorDraft[][] = [];
  for (let i = 0; i < anchors.length; i += SLICER_BATCH_SIZE) batches.push(anchors.slice(i, i + SLICER_BATCH_SIZE));

  const usingCli = slot === 'fast_extract' && isSlowCli;
  const concurrency = usingCli ? (fastKind === 'antigravity_acp' ? 3 : 2) : isPPStructureDoc ? 5 : 3;
  const timeoutMs = p.batchTimeoutMs !== undefined && Number.isFinite(p.batchTimeoutMs) && p.batchTimeoutMs >= 10
    ? Math.floor(p.batchTimeoutMs)
    : usingCli ? 120_000 : 28_000;

  let providerId: string | null = null;
  let modelId: string | null = null;
  let batchesFailed = 0;
  let batchesRetried = 0;
  let circuitOpen = false;
  let completedMainBatches = 0;
  const mainBatchStates: BatchSettlement[] = new Array<BatchSettlement>(batches.length).fill('pending');
  const failureReasons: string[] = [];
  const acceptedByAnchorId = new Map<string, LlmSliceSynthesisPayload['slices'][number]>();
  const newThemesByOrder = new Map<number, LlmSliceSynthesisPayload['newThemes']>();
  const fullFailedBatchesByIdx = new Map<number, ParsedAnchorDraft[]>();
  const partialMissingByIdx = new Map<number, ParsedAnchorDraft[]>();

  const recordFailureReason = (raw: string) => {
    const safe = redactParserSecrets(sanitizeSlicerText(raw)).replace(/\s+/g, ' ').trim().slice(0, 200);
    if (safe && failureReasons.length < MAX_SYNTHESIS_FAILURE_REASONS && !failureReasons.includes(safe)) {
      failureReasons.push(safe);
    }
  };

  type PromptThemeSummary = { slug: string; label: string; takeaway: string };
  type SingleBatchOutcome =
    | { ok: true; res: { data: LlmSliceSynthesisPayload; providerId: string; modelId: string } }
    | { ok: false; modelNotConfigured: boolean; reason: string };

  const executeSingleBatch = async (
    batch: ParsedAnchorDraft[],
    batchLabel: string,
    totalLabel: string,
    themesList: ReadonlyArray<PromptThemeSummary>,
    preferReuse: boolean,
  ): Promise<SingleBatchOutcome> => {
    throwIfAborted(ctx.signal, 'Stage 01 slice synthesis cancelled by caller AbortSignal.');
    const themesHeader = preferReuse
      ? 'Existing Project Themes (strongly prefer reusing matching `slug`s from this list; only add to `newThemes` if an anchor genuinely does not fit any existing theme):'
      : 'Existing Project Themes (reuse matching `slug`s before proposing `newThemes`):';
    const themesBlock = themesList.length
      ? themesList.map((t) => `- slug="${t.slug}" | label="${t.label}" | takeaway="${t.takeaway}"`).join('\n')
      : '(No project themes yet — propose 2 to 4 concise analytical themes in `newThemes`.)';
    const anchorsBlock = batch
      .map((a) => {
        const spk = a.speaker ? ` | speaker="${sanitizeSlicerText(a.speaker)}"` : '';
        return `[${a.id}] kind=${a.anchorKind} | locator="${sanitizeSlicerText(a.locator)}"${spk}\n${sanitizeSlicerText(a.rawText).slice(0, 900)}`;
      })
      .join('\n\n');
    const directive = isPPStructureDoc
      ? `CRITICAL COVERAGE RULE (Batch ${batchLabel}/${totalLabel}): Emit ONE grounded slice for EVERY SINGLE anchor listed below `
        + `(${batch.length} anchors -> ${batch.length} slices). Never drop, merge, or skip any anchorId.`
      : 'Parsed Source Anchors (every slice MUST reference a valid `anchorId` from this list):';
    const userPrompt = [
      `Project Title: ${p.projectTitle}`,
      `Source ID: ${p.sourceId} | Title: ${p.rawTitle} | Modality: ${p.modality} | Summary: ${sanitizeSlicerText(p.summary)}`,
      '', themesHeader, themesBlock,
      '', `Existing Project Signals (reuse canonical naming when matching): ${signalsBlock}`,
      '', directive, anchorsBlock,
    ].join('\n');

    const batchController = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    try {
      const abortPromise = ctx.signal
        ? new Promise<never>((_r, rej) => {
            onAbort = () => {
              const abortErr = makeAbortError('Stage 01 slice synthesis cancelled by caller AbortSignal.', ctx.signal);
              batchController.abort(abortErr);
              rej(abortErr);
            };
            if (ctx.signal!.aborted) onAbort();
            else ctx.signal!.addEventListener('abort', onAbort, { once: true });
          })
        : null;
      throwIfAborted(ctx.signal, 'Stage 01 slice synthesis cancelled by caller AbortSignal.');

      const callPromise = ctx.modelRouter.generateStructured({
        slot, schemaName: 'multimodal_slice_synthesis',
        outputSchema: LlmSliceSynthesisSchema, systemInstruction: p.systemInstruction, userPrompt,
        signal: batchController.signal,
      });
      // Prevent unhandled rejection if timeout/abort settles Promise.race before callPromise rejects.
      callPromise.catch(() => undefined);

      const timeoutPromise = new Promise<never>((_r, rej) => {
        timer = setTimeout(() => {
          timedOut = true;
          const timeoutErr = new Error(`Stage 01 slice synthesis batch ${batchLabel} timed out after ${timeoutMs}ms`);
          batchController.abort(timeoutErr);
          rej(timeoutErr);
        }, timeoutMs);
      });
      const res = await Promise.race(abortPromise ? [callPromise, timeoutPromise, abortPromise] : [callPromise, timeoutPromise]);
      throwIfAborted(ctx.signal, 'Stage 01 slice synthesis cancelled by caller AbortSignal.');
      return { ok: true, res };
    } catch (err) {
      // STRICT SINGLE-SOURCE CANCELLATION RULE:
      // Only `ctx.signal?.aborted` represents caller/user cancellation.
      // Per-batch timeout (`timedOut`) and provider-internal AbortErrors (e.g. SDK/HTTP timeout)
      // must both be treated as single-batch failures rather than aborting the whole document.
      if (ctx.signal?.aborted) {
        throw makeAbortError('Stage 01 slice synthesis cancelled by caller AbortSignal.', ctx.signal);
      }
      if (timedOut) {
        return { ok: false, modelNotConfigured: false, reason: `Stage 01 slice synthesis batch ${batchLabel} timed out after ${timeoutMs}ms` };
      }
      if (err instanceof ModelNotConfiguredError) {
        return { ok: false, modelNotConfigured: true, reason: err.message };
      }
      return { ok: false, modelNotConfigured: false, reason: err instanceof Error ? err.message : String(err) };
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort && ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
    }
  };

  const baseThemes: PromptThemeSummary[] = p.existingThemes.map((t) => ({ slug: t.slug, label: t.label, takeaway: t.takeaway }));

  const collectThemesThrough = (maxOrderExclusive: number): PromptThemeSummary[] => {
    const merged: PromptThemeSummary[] = [...baseThemes];
    const seen = new Set(merged.map((t) => normalizeThemeSlug(t.slug)));
    for (const [order, list] of Array.from(newThemesByOrder.entries()).sort((a, b) => a[0] - b[0])) {
      if (order >= maxOrderExclusive) continue;
      for (const th of list) {
        const slug = normalizeThemeSlug(th.slug || th.label);
        if (slug && !seen.has(slug)) {
          seen.add(slug);
          merged.push({ slug, label: th.label, takeaway: th.takeaway });
        }
      }
    }
    return merged;
  };

  const processMainBatch = async (batchIndex: number, themesList: ReadonlyArray<PromptThemeSummary>, preferReuse: boolean) => {
    throwIfAborted(ctx.signal, 'Stage 01 slice synthesis cancelled by caller AbortSignal.');
    if (circuitOpen) return;
    const batch = batches[batchIndex]!;
    const batchAnchorIds = new Set(batch.map((a) => a.id));
    const outcome = await executeSingleBatch(batch, String(batchIndex + 1), String(batches.length), themesList, preferReuse);
    completedMainBatches += 1;

    if (outcome.ok) {
      providerId ??= outcome.res.providerId;
      modelId ??= outcome.res.modelId;
      const seenInBatch = new Set<string>();
      for (const sl of outcome.res.data.slices ?? []) {
        if (!batchAnchorIds.has(sl.anchorId) || seenInBatch.has(sl.anchorId)) continue;
        seenInBatch.add(sl.anchorId);
        if (!acceptedByAnchorId.has(sl.anchorId)) acceptedByAnchorId.set(sl.anchorId, sl);
      }
      if (seenInBatch.size === 0 && batch.length > 0) {
        batchesFailed += 1;
        mainBatchStates[batchIndex] = 'failed';
        recordFailureReason(`Batch ${batchIndex + 1} returned 0 valid slices for its input anchors.`);
        fullFailedBatchesByIdx.set(batchIndex, batch);
        if (hasAdjacentFailureRun(mainBatchStates, SLICER_CIRCUIT_BREAKER_THRESHOLD)) circuitOpen = true;
      } else {
        mainBatchStates[batchIndex] = 'succeeded';
        newThemesByOrder.set(batchIndex, outcome.res.data.newThemes ?? []);
        if (isPPStructureDoc) {
          const missing = batch.filter((a) => !seenInBatch.has(a.id));
          if (missing.length > 0) partialMissingByIdx.set(batchIndex, missing);
        }
      }
    } else {
      batchesFailed += 1;
      mainBatchStates[batchIndex] = 'failed';
      recordFailureReason(outcome.reason);
      fullFailedBatchesByIdx.set(batchIndex, batch);
      if (outcome.modelNotConfigured || hasAdjacentFailureRun(mainBatchStates, SLICER_CIRCUIT_BREAKER_THRESHOLD)) {
        circuitOpen = true;
      }
    }
    ctx.emitStep?.(`Synthesizing Stage 01 slices (${completedMainBatches}/${batches.length} batches)…`);
  };

  if (batches.length > 0) {
    // Batch 1 runs first alone so initial themes are established before batches 2..N run concurrently.
    await processMainBatch(0, baseThemes, baseThemes.length > 0);
    if (batches.length > 1 && !circuitOpen) {
      const sharedThemes = collectThemesThrough(1);
      const remainingIndices = Array.from({ length: batches.length - 1 }, (_, i) => i + 1);
      await runWithBackpressure({
        items: remainingIndices,
        concurrency,
        signal: ctx.signal,
        isCircuitOpen: () => circuitOpen,
        initialDispatched: 1,
        states: mainBatchStates,
        preFirstSuccessDispatchCap: 1 + SLICER_CIRCUIT_BREAKER_THRESHOLD + concurrency,
        worker: async (batchIndex) => {
          await processMainBatch(batchIndex, sharedThemes, sharedThemes.length > 0);
        },
      });
    }
  }

  throwIfAborted(ctx.signal, 'Stage 01 slice synthesis cancelled by caller AbortSignal.');

  // Single retry round when circuit breaker is closed, at least 1 anchor succeeded in main round, and anchors are still missing.
  if (!circuitOpen && acceptedByAnchorId.size > 0) {
    const retryBatches: ParsedAnchorDraft[][] = [];
    const queuedForRetry = new Set<string>();

    for (const [, failedBatch] of Array.from(fullFailedBatchesByIdx.entries()).sort((a, b) => a[0] - b[0])) {
      const rem = failedBatch.filter((a) => !acceptedByAnchorId.has(a.id) && !queuedForRetry.has(a.id));
      for (const a of rem) queuedForRetry.add(a.id);
      if (rem.length > 5) {
        const mid = Math.ceil(rem.length / 2);
        retryBatches.push(rem.slice(0, mid), rem.slice(mid));
      } else if (rem.length > 0) {
        retryBatches.push(rem);
      }
    }

    const scatteredMissing: ParsedAnchorDraft[] = [];
    for (const [, missingList] of Array.from(partialMissingByIdx.entries()).sort((a, b) => a[0] - b[0])) {
      for (const a of missingList) {
        if (!acceptedByAnchorId.has(a.id) && !queuedForRetry.has(a.id)) {
          queuedForRetry.add(a.id);
          scatteredMissing.push(a);
        }
      }
    }
    for (let i = 0; i < scatteredMissing.length; i += SLICER_BATCH_SIZE) {
      retryBatches.push(scatteredMissing.slice(i, i + SLICER_BATCH_SIZE));
    }

    if (retryBatches.length > 0) {
      const retryThemes = collectThemesThrough(batches.length);
      const retryBatchStates: BatchSettlement[] = new Array<BatchSettlement>(retryBatches.length).fill('pending');
      let completedRetryBatches = 0;
      await runWithBackpressure({
        items: retryBatches,
        concurrency,
        signal: ctx.signal,
        isCircuitOpen: () => circuitOpen,
        initialDispatched: 0,
        states: retryBatchStates,
        preFirstSuccessDispatchCap: SLICER_CIRCUIT_BREAKER_THRESHOLD + concurrency,
        worker: async (retryBatch, retryIdx) => {
          throwIfAborted(ctx.signal, 'Stage 01 slice synthesis cancelled by caller AbortSignal.');
          if (circuitOpen) return;
          batchesRetried += 1;
          const retryAnchorIds = new Set(retryBatch.map((a) => a.id));
          const outcome = await executeSingleBatch(
            retryBatch,
            `retry-${retryIdx + 1}`,
            String(retryBatches.length),
            retryThemes,
            retryThemes.length > 0,
          );
          completedRetryBatches += 1;
          if (outcome.ok) {
            providerId ??= outcome.res.providerId;
            modelId ??= outcome.res.modelId;
            const seenInRetry = new Set<string>();
            for (const sl of outcome.res.data.slices ?? []) {
              if (!retryAnchorIds.has(sl.anchorId) || seenInRetry.has(sl.anchorId)) continue;
              seenInRetry.add(sl.anchorId);
              if (!acceptedByAnchorId.has(sl.anchorId)) acceptedByAnchorId.set(sl.anchorId, sl);
            }
            if (seenInRetry.size === 0 && retryBatch.length > 0) {
              retryBatchStates[retryIdx] = 'failed';
              recordFailureReason(`Retry batch ${retryIdx + 1} returned 0 valid slices for its input anchors.`);
              if (hasAdjacentFailureRun(retryBatchStates, SLICER_CIRCUIT_BREAKER_THRESHOLD)) circuitOpen = true;
            } else {
              retryBatchStates[retryIdx] = 'succeeded';
              newThemesByOrder.set(batches.length + retryIdx, outcome.res.data.newThemes ?? []);
            }
          } else {
            retryBatchStates[retryIdx] = 'failed';
            recordFailureReason(outcome.reason);
            if (outcome.modelNotConfigured || hasAdjacentFailureRun(retryBatchStates, SLICER_CIRCUIT_BREAKER_THRESHOLD)) {
              circuitOpen = true;
            }
          }
          ctx.emitStep?.(`Retrying missing Stage 01 slices (${completedRetryBatches}/${retryBatches.length} batches)…`);
        },
      });
    }
  }

  throwIfAborted(ctx.signal, 'Stage 01 slice synthesis cancelled by caller AbortSignal.');

  // Deterministic theme merge by original batch index (independent of async completion order).
  const mergedNewThemes: LlmSliceSynthesisPayload['newThemes'] = [];
  const seenMergedThemeSlugs = new Set<string>();
  for (const [, themeList] of Array.from(newThemesByOrder.entries()).sort((a, b) => a[0] - b[0])) {
    for (const th of themeList) {
      const slug = normalizeThemeSlug(th.slug || th.label);
      if (slug && !seenMergedThemeSlugs.has(slug)) {
        seenMergedThemeSlugs.add(slug);
        mergedNewThemes.push(th);
      }
    }
  }

  const orderedSlices = anchors
    .map((a) => acceptedByAnchorId.get(a.id))
    .filter((s): s is LlmSliceSynthesisPayload['slices'][number] => Boolean(s));

  return {
    payload: { newThemes: mergedNewThemes, slices: orderedSlices },
    providerId,
    modelId,
    stats: {
      batchSize: SLICER_BATCH_SIZE,
      batchesTotal: batches.length,
      batchesFailed,
      batchesRetried,
      llmSliceCount: orderedSlices.length,
      backfilledSliceCount: 0,
      circuitOpen,
      failureReasons,
    },
  };
}

function reconcileThemesAndSlices(p: {
  projectId: string; rawTitle: string; modality: SourceModality; parserId?: string; isPPStructureDoc: boolean;
  anchorMap: Map<string, ParsedAnchorDraft>; existingThemes: ThemeRow[]; distinctSignals: string[];
  synthesisPayload: LlmSliceSynthesisPayload; usedSliceIds: Set<string>; nextSliceStart: number;
}): { preparedSlices: PreparedSliceRecord[]; candidateNewThemes: ProjectThemeItem[] } {
  const { projectId, rawTitle, modality, parserId, isPPStructureDoc, anchorMap, existingThemes, distinctSignals, usedSliceIds } = p;
  const themeBySlug = new Map<string, ThemeEntry>(
    existingThemes.map((t) => [t.slug, { id: t.id, slug: t.slug, label: t.label, takeaway: t.takeaway, description: t.description, origin: t.origin, isNew: false }]),
  );
  const ensureTheme = (rawSlug: string, meta?: { label?: string; takeaway?: string; description?: string }): string => {
    const slug = normalizeThemeSlug(rawSlug);
    if (!slug) return '';
    if (!themeBySlug.has(slug)) {
      const label = meta?.label?.trim() || humanizeSlug(slug);
      themeBySlug.set(slug, {
        id: `${projectId}::theme::${slug}`, slug, label, origin: 'agent', isNew: true,
        takeaway: meta?.takeaway?.trim() || `Empirical observations related to ${label.toLowerCase()} in ${rawTitle}.`,
        description: meta?.description?.trim() || meta?.takeaway?.trim() || `Stage 01 theme induced from ${rawTitle}.`,
      });
    }
    return slug;
  };
  for (const th of p.synthesisPayload.newThemes ?? []) ensureTheme(th.slug || th.label, th);

  let nextSlice = p.nextSliceStart;
  const preparedSlices = p.synthesisPayload.slices.map((rawSl, idx): PreparedSliceRecord => {
    const anc = anchorMap.get(rawSl.anchorId)!;
    const id = allocatePrefixedId(usedSliceIds, 'SLC-', nextSlice++);
    const cleanThemes = Array.from(new Set((rawSl.themeSlugs ?? []).map((s) => ensureTheme(s)).filter(Boolean)));
    if (!cleanThemes.length) cleanThemes.push(ensureTheme(existingThemes[0]?.slug || normalizeThemeSlug(rawTitle) || 'field-observations'));
    const cleanSignals = Array.from(new Set((rawSl.signals ?? []).map((s) => s.trim()).filter(Boolean)));
    const finalSignals = cleanSignals.length ? cleanSignals.slice(0, 6) : extractHeuristicSignals(anc.rawText, rawTitle, distinctSignals);

    let audioRangeJson: [number, number] | null = null;
    let videoRangeJson: [number, number] | null = null;
    let regionId: string | null = null;
    let keyframeId: string | null = null;
    let loc = anc.locator;
    if ((modality === 'audio' || modality === 'video') && anc.startSec !== null && anc.endSec !== null && anc.endSec > anc.startSec) {
      if (modality === 'audio') audioRangeJson = [anc.startSec, anc.endSec];
      else videoRangeJson = [anc.startSec, anc.endSec];
      loc = formatTimeRangeLocator(anc.startSec, anc.endSec);
    }
    if (modality === 'image' && anc.anchorKind === 'image_region' && anc.bboxJson) {
      regionId = anc.id;
      loc = anc.locator.split('·')[0]?.trim() || anc.locator;
    }
    if (modality === 'video' && anc.anchorKind === 'video_keyframe' && anc.startSec !== null) keyframeId = anc.id;

    const anchorText = sanitizeSlicerText(anc.rawText).trim();
    const reqQuote = rawSl.rawQuote ? sanitizeSlicerText(rawSl.rawQuote).trim() : undefined;
    const preserveFull = isPPStructureDoc && (anc.anchorKind === 'paragraph' || anc.anchorKind === 'figure' || anc.anchorKind === 'footnote');
    const rawQuote = !preserveFull && reqQuote && anchorText.includes(reqQuote) ? reqQuote : anchorText.slice(0, 1200).replace(/[\uD800-\uDBFF]$/, '') || null;
    const reqHi = rawSl.highlightSpan ? sanitizeSlicerText(rawSl.highlightSpan).trim() : undefined;
    const highlightSpan = reqHi && rawQuote?.includes(reqHi) ? reqHi : preserveFull && reqQuote && rawQuote?.includes(reqQuote) ? reqQuote : null;
    const headline = sanitizeSliceHeadline({ candidate: sanitizeSlicerText(rawSl.headline).trim(), cleanText: anchorText, locator: sanitizeSlicerText(loc), sourceTitle: rawTitle, idx });
    const fbMethod = defaultMethodForAnchor(modality, anc.anchorKind, parserId);
    const rawMethod = rawSl.method.trim();
    const method = sanitizeSlicerText(isPPStructureDoc && (!rawMethod || /^(?:field record|multimodal|gemini)/i.test(rawMethod)) ? fbMethod : rawMethod || fbMethod);

    return {
      id, anchorId: anc.id, method, locator: sanitizeSlicerText(loc), headline,
      summary: sanitizeSlicerText(rawSl.summary).trim() || anchorText.slice(0, 260) || headline,
      fields: (rawSl.fields ?? []).map((f) => ({ label: sanitizeSlicerText(f.label), value: sanitizeSlicerText(f.value) })),
      signals: finalSignals.map(sanitizeSlicerText).filter(Boolean), themeSlugs: cleanThemes, epistemicBoundary: sanitizeSlicerText(rawSl.epistemicBoundary).trim()
        || `Directly documents ${anc.anchorKind.replace(/_/g, ' ')} at ${loc} in "${rawTitle}", `
          + 'but requires independent cross-source corroboration to generalize.',
      rawQuote, highlightSpan, audioRangeJson, videoRangeJson, regionId, keyframeId, embeddingText: rawQuote ?? rawTitle,
    };
  });

  const candidateNewThemes: ProjectThemeItem[] = Array.from(themeBySlug.values())
    .filter((t) => t.isNew)
    .map(({ id, slug, label, takeaway, description }) => ({ id, slug, label, takeaway, description, origin: 'agent' as const }));
  return { preparedSlices, candidateNewThemes };
}

export function createMultimodalSlicerSkill(options?: CreateMultimodalSlicerOptions): SkillModule<MultimodalSlicerInput, MultimodalSlicerOutput> {
  const parserAdapter = options?.parser ?? createDefaultModalityParser();
  return {
    name: 'multimodal-slicer', slot: 'multimodal_ingest', skillMdPath: SKILL_MD_PATH, inputSchema: MultimodalSlicerInputSchema, outputSchema: MultimodalSlicerOutputSchema,

    async run(rawInput: MultimodalSlicerInput, ctx: SkillExecutionContext): Promise<MultimodalSlicerOutput> {
      throwIfAborted(ctx.signal);
      const startedAt = new Date();
      const skillDoc = loadSkillMarkdown(SKILL_MD_PATH);
      const input = MultimodalSlicerInputSchema.parse(rawInput ?? {});
      const duplicatePolicy = input.duplicatePolicy ?? 'reject';

      // 1. Preload project, Stage 01 rows & global source IDs (anchor/slice collisions resolved under LOCK TABLE in tx)
      const [projectRows, existingSources, existingThemes, existingSlices, allGlobalSources] = await Promise.all([
        ctx.db.select().from(schema.projects).where(eq(schema.projects.id, ctx.projectId)),
        ctx.db.select().from(schema.sources).where(eq(schema.sources.projectId, ctx.projectId)).orderBy(asc(schema.sources.sortOrder), asc(schema.sources.id)),
        ctx.db.select().from(schema.projectThemes).where(eq(schema.projectThemes.projectId, ctx.projectId)).orderBy(asc(schema.projectThemes.sortOrder), asc(schema.projectThemes.id)),
        ctx.db.select({ id: schema.dataSlices.id, signals: schema.dataSlices.signals }).from(schema.dataSlices).where(eq(schema.dataSlices.projectId, ctx.projectId)),
        ctx.db.select({ id: schema.sources.id, projectId: schema.sources.projectId }).from(schema.sources),
      ]);
      const project = projectRows[0];
      if (!project) throw new ProjectNotFoundError(ctx.projectId);

      const requestedSourceId = input.sourceId?.trim() || null;
      if (requestedSourceId) {
        const owner = allGlobalSources.find((s) => s.id === requestedSourceId);
        if (owner && owner.projectId !== ctx.projectId) throw new Error(`Source ID "${requestedSourceId}" already exists in another project ("${owner.projectId}").`);
      }
      const existingSource = requestedSourceId ? existingSources.find((s) => s.id === requestedSourceId) : undefined;
      if (requestedSourceId && existingSource && existingSource.deletedAt !== null) {
        throw new SourceTargetConflictError(requestedSourceId, 'SOURCE_DELETED_CONCURRENTLY');
      }
      if (requestedSourceId && duplicatePolicy === 'replace' && !existingSource) {
        throw new SourceTargetConflictError(requestedSourceId, 'SOURCE_DELETED_CONCURRENTLY');
      }
      const hadExistingSource = Boolean(existingSource);
      const expectedUpdatedAtMs = existingSource?.updatedAt ? new Date(existingSource.updatedAt).getTime() : null;
      const expectedContentSha256 = existingSource?.contentSha256 ?? null;
      const expectedBlobKey = existingSource?.blobKey ?? null;

      // 2. Resolve binary/text payload before checking slot gate or writing blobs
      const hasFreshInline = Boolean(input.fileBase64?.trim() && !input.blobKey?.trim());
      const hasNewBlobKey = Boolean(input.blobKey?.trim() && input.blobKey.trim() !== existingSource?.blobKey);
      const hasFreshNoteOnly = Boolean(input.content !== null && input.content !== undefined && !hasFreshInline && !input.blobKey?.trim());
      const previousBlobKey = existingSource?.blobKey ?? null;
      const dataUriMime = input.fileBase64 ? (/^data:([^;,]+);base64,/i.exec(input.fileBase64.trim())?.[1]?.trim() || '') : '';

      let buffer: Buffer | undefined;
      let resolvedBlobKey = input.blobKey?.trim() || (hasFreshInline || hasFreshNoteOnly ? null : previousBlobKey);
      let resolvedMimeType = input.mimeType?.trim() || dataUriMime || (hasFreshInline || hasNewBlobKey || hasFreshNoteOnly ? '' : (existingSource?.mimeType || ''));
      let localPath: string | undefined;

      if (input.fileBase64?.trim()) {
        buffer = Buffer.from(input.fileBase64.trim().replace(/^data:[^;]+;base64,/, ''), 'base64');
        if (!resolvedMimeType && !input.filename?.trim()) resolvedMimeType = detectBufferMimeType(buffer, input.filename, input.modality);
      } else if (resolvedBlobKey) {
        const readRes = await ctx.blobStorage.readBlobBuffer(ctx.projectId, resolvedBlobKey);
        buffer = readRes.buffer;
        if (!resolvedMimeType) resolvedMimeType = readRes.mimeType;
        const streamInfo = await ctx.blobStorage.getBlobStreamUrl(ctx.projectId, resolvedBlobKey);
        if (streamInfo.kind === 'local_path') localPath = streamInfo.absolutePath;
      }

      const hasTypeHint = Boolean(hasFreshInline || hasNewBlobKey || input.mimeType?.trim() || input.filename?.trim() || (input.content !== null && input.content !== undefined));
      const filenameHint = input.filename?.trim() || (hasFreshInline || hasNewBlobKey || hasFreshNoteOnly ? undefined : existingSource?.filename);
      const rawModality = inferSourceModality(resolvedMimeType, filenameHint, input.modality ?? (hasTypeHint ? null : (existingSource?.modality ?? null)));
      const rawTitle = input.title?.trim() || existingSource?.title || (input.filename ? path.basename(input.filename.trim(), path.extname(input.filename.trim())) : '') || 'Untitled Field Source';
      const rawFilename = input.filename?.trim() || existingSource?.filename || defaultFilenameForNote(rawTitle, rawModality);
      const isBinary = isBinaryMediaInput({ mimeType: resolvedMimeType || null, filename: filenameHint ?? rawFilename, buffer, textContent: input.content ?? undefined });
      if (!resolvedMimeType) resolvedMimeType = detectBufferMimeType(buffer, input.filename, rawModality) || inferDefaultMimeType(filenameHint ?? '', rawModality, isBinary);

      const contentSha256 =
        input.contentSha256?.trim().toLowerCase() ||
        (buffer && buffer.byteLength > 0
          ? computeBufferSha256(buffer)
          : hasFreshNoteOnly && input.content !== null && input.content !== undefined
            ? computeBufferSha256(Buffer.from(input.content, 'utf8'))
            : existingSource?.contentSha256 ?? null);

      const globalSourceIds = new Set(allGlobalSources.map((s) => s.id));
      const sourceId = existingSource?.id || requestedSourceId || allocatePrefixedId(globalSourceIds, 'SRC-', Math.max(existingSources.length + 1, maxIdSuffix(globalSourceIds, 'SRC-') + 1));

      // 3. Parse source into granular anchors
      throwIfAborted(ctx.signal);
      const activeParser = options?.parser ?? ctx.modalityParser ?? parserAdapter;
      const parseResult = await activeParser.parse(
        {
          projectId: ctx.projectId, sourceId, title: rawTitle, filename: rawFilename, mimeType: resolvedMimeType, modality: rawModality, buffer, localPath,
          textContent: input.content ?? undefined, dateRecorded: input.dateRecorded ?? existingSource?.dateRecorded ?? undefined,
        },
        { modelRouter: ctx.modelRouter, emitStep: ctx.emitStep, signal: ctx.signal },
      );
      throwIfAborted(ctx.signal);

      const modality = parseResult.modality;
      const seenAnchorIds = new Set<string>();
      const anchors: ParsedAnchorDraft[] = parseResult.anchors.map((anc, idx) => ({
        ...anc,
        id: dedupeAnchorId(anc.id?.trim() || `${sourceId}-anc-${String(idx + 1).padStart(2, '0')}`, sourceId, seenAnchorIds, idx),
        structuredPayloadJson: mergeAnchorMeta(anc.structuredPayloadJson, parseResult),
      }));
      if (!anchors.length) throw new Error('The source parser returned no usable anchors.');
      const anchorMap = new Map(anchors.map((a) => [a.id, a]));
      const distinctSignals = Array.from(new Set(existingSlices.flatMap((sl) => sl.signals ?? [])));

      // 4. Synthesize slices, dynamic themes, signals & epistemic boundaries
      const isPPStructureDoc = parseResult.parserId === 'pp-structure-v3';
      const fastCfg = await ctx.modelRouter.isSlotConfigured('fast_extract');
      const mmCfg = await ctx.modelRouter.isSlotConfigured('multimodal_ingest');
      const fastKind = fastCfg ? await ctx.modelRouter.getSlotProviderKind?.('fast_extract').catch(() => null) : null;
      const isSlowCli = Boolean(fastKind && SLOW_CLI_KINDS.has(fastKind));
      const synthesisSlot: 'multimodal_ingest' | 'fast_extract' | null = isPPStructureDoc
        ? (fastCfg && (!isSlowCli || !mmCfg) ? 'fast_extract' : mmCfg ? 'multimodal_ingest' : null)
        : isBinary
          ? (mmCfg ? 'multimodal_ingest' : fastCfg ? 'fast_extract' : null)
          : (fastCfg ? 'fast_extract' : mmCfg ? 'multimodal_ingest' : null);

      let synthesisPayload: LlmSliceSynthesisPayload;
      let usedProviderId: string | null = parseResult.providerId;
      let usedModelId: string | null = parseResult.modelId;
      let synthesisStats: SynthesisRunStats = {
        batchSize: SLICER_BATCH_SIZE,
        batchesTotal: 0,
        batchesFailed: 0,
        batchesRetried: 0,
        llmSliceCount: 0,
        backfilledSliceCount: 0,
        circuitOpen: false,
        failureReasons: [],
      };

      throwIfAborted(ctx.signal);
      if (synthesisSlot) {
        ctx.emitStep?.(`Synthesizing Stage 01 slices, themes, signals & epistemic boundaries (${synthesisSlot})…`);
        const batched = await runBatchedLlmSynthesis({
          ctx, slot: synthesisSlot, isSlowCli, fastKind: fastKind ?? null, isPPStructureDoc, projectTitle: project.title,
          sourceId, rawTitle, modality, summary: parseResult.summary, existingThemes, distinctSignals, anchors, systemInstruction: skillDoc.body,
          batchTimeoutMs: options?.batchTimeoutMs,
        });
        synthesisPayload = batched.payload;
        synthesisStats = batched.stats;
        usedProviderId ??= batched.providerId;
        usedModelId ??= batched.modelId;
      } else {
        ctx.emitStep?.('Synthesizing deterministic Stage 01 slices & epistemic boundaries…');
        synthesisPayload = buildDeterministicSliceSynthesis({ sourceTitle: rawTitle, modality, anchors, existingThemes, existingSignals: distinctSignals, parserId: parseResult.parserId });
        synthesisStats.backfilledSliceCount = synthesisPayload.slices.length;
      }
      throwIfAborted(ctx.signal);

      // Set-based anchor coverage reconciliation (strict deduplication + deterministic backfill in original anchor order).
      const llmByAnchor = new Map<string, LlmSliceSynthesisPayload['slices'][number]>();
      for (const sl of synthesisPayload.slices) {
        if (anchorMap.has(sl.anchorId) && !llmByAnchor.has(sl.anchorId)) {
          llmByAnchor.set(sl.anchorId, sl);
        }
      }
      if (synthesisSlot) {
        synthesisStats.llmSliceCount = llmByAnchor.size;
      }
      if (isPPStructureDoc) {
        const missingAnchors = anchors.filter((a) => !llmByAnchor.has(a.id));
        if (missingAnchors.length > 0) {
          const availThemes: ThemeRow[] = [
            ...existingThemes,
            ...(synthesisPayload.newThemes ?? []).map((t, idx) => {
              const slug = normalizeThemeSlug(t.slug || t.label) || `theme-${idx}`;
              return {
                id: `${ctx.projectId}::theme::${slug}`, projectId: ctx.projectId, slug, label: t.label, takeaway: t.takeaway, description: t.description,
                origin: 'agent' as const, sortOrder: existingThemes.length + idx, createdAt: startedAt, updatedAt: startedAt,
              };
            }),
          ];
          const backfill = buildDeterministicSliceSynthesis({
            sourceTitle: rawTitle, modality, anchors: missingAnchors, existingThemes: availThemes, existingSignals: distinctSignals, parserId: parseResult.parserId,
          });
          if (synthesisSlot) synthesisStats.backfilledSliceCount = backfill.slices.length;
          const byAnchor = new Map<string, LlmSliceSynthesisPayload['slices'][number]>(llmByAnchor);
          for (const sl of backfill.slices) if (!byAnchor.has(sl.anchorId)) byAnchor.set(sl.anchorId, sl);
          synthesisPayload = {
            newThemes: [...(synthesisPayload.newThemes ?? []), ...(backfill.newThemes ?? [])],
            slices: anchors.map((a) => byAnchor.get(a.id)).filter((s): s is LlmSliceSynthesisPayload['slices'][number] => Boolean(s)),
          };
        } else {
          synthesisPayload = {
            ...synthesisPayload,
            slices: anchors.map((a) => llmByAnchor.get(a.id)).filter((s): s is LlmSliceSynthesisPayload['slices'][number] => Boolean(s)),
          };
        }
      } else {
        const dedupedSlices = Array.from(llmByAnchor.values());
        if (dedupedSlices.length > 0) {
          synthesisPayload = { ...synthesisPayload, slices: dedupedSlices };
        } else {
          synthesisPayload = buildDeterministicSliceSynthesis({ sourceTitle: rawTitle, modality, anchors, existingThemes, existingSignals: distinctSignals, parserId: parseResult.parserId });
          if (synthesisSlot) synthesisStats.backfilledSliceCount = synthesisPayload.slices.length;
        }
      }

      // 5. Reconcile dynamic themes and prepare slice records
      const usedSliceIds = new Set(existingSlices.map((s) => s.id));
      const { preparedSlices, candidateNewThemes } = reconcileThemesAndSlices({
        projectId: ctx.projectId, rawTitle, modality, parserId: parseResult.parserId, isPPStructureDoc,
        anchorMap, existingThemes, distinctSignals, synthesisPayload, usedSliceIds,
        nextSliceStart: Math.max(existingSlices.length + 1, maxIdSuffix(usedSliceIds, 'SLC-') + 1),
      });

      // 6. Compute 768-d normalized embeddings if `embedding` slot is configured
      throwIfAborted(ctx.signal);
      let sliceEmbeddings: Array<number[] | null> = preparedSlices.map(() => null);
      let resolvedEmbeddingModelId: string | null = null;
      let embeddingSpaceId: string | null = null;
      let embeddedSliceCount = 0;
      if (await ctx.modelRouter.isSlotConfigured('embedding')) {
        throwIfAborted(ctx.signal);
        ctx.emitStep?.('Computing 768-d semantic slice embeddings…');
        try {
          const embRes = await ctx.modelRouter.embedTexts(preparedSlices.map((s) => s.embeddingText), { isQuery: false, signal: ctx.signal });
          throwIfAborted(ctx.signal);
          resolvedEmbeddingModelId = embRes.modelId;
          embeddingSpaceId = embRes.embeddingSpaceId ?? embRes.modelId;
          sliceEmbeddings = preparedSlices.map((_, idx) => {
            const rawVec = embRes.vectors[idx];
            if (!rawVec?.length) return null;
            const norm = normalizeEmbeddingTo768(rawVec);
            if (!norm.some((v) => v !== 0)) return null;
            embeddedSliceCount += 1;
            return norm;
          });
        } catch (embErr) {
          if (ctx.signal?.aborted) {
            throw makeAbortError('Embedding computation cancelled by caller AbortSignal.', ctx.signal);
          }
          sliceEmbeddings = preparedSlices.map(() => null);
          resolvedEmbeddingModelId = embeddingSpaceId = null;
          embeddedSliceCount = 0;
        }
      }

      // 7. Persist binary blob & verify FK safety for `providerId` before opening tx
      let newlyWrittenBlobKey: string | null = null;
      const sizeBytes = buffer?.byteLength ?? (hasFreshInline || hasFreshNoteOnly ? null : (existingSource?.sizeBytes ?? null));
      const now = new Date();
      let finalSourceId = sourceId;
      let committedAnchors = anchors;
      let committedCreatedThemes = candidateNewThemes;
      let committedPreviousBlobKey = previousBlobKey;
      let committedPageUpdate!: PageUpdateNotice;
      let committedAssistantMessage!: AgentMessage;

      try {
        throwIfAborted(ctx.signal);
        if (isBinary && buffer && (hasFreshInline || !resolvedBlobKey)) {
          ctx.emitStep?.(`Storing multimodal blob "${rawFilename}"…`);
          throwIfAborted(ctx.signal);
          const stored = await ctx.blobStorage.putBlob({ projectId: ctx.projectId, filename: rawFilename, mimeType: resolvedMimeType, buffer });
          newlyWrittenBlobKey = resolvedBlobKey = stored.blobKey;
          // Immediately re-check cancellation to close the write-blob abort window.
          throwIfAborted(ctx.signal);
        }
        const fkSafeProviderId = usedProviderId
          ? (await ctx.db.select({ id: schema.providerProfiles.id }).from(schema.providerProfiles).where(eq(schema.providerProfiles.id, usedProviderId)))[0]?.id ?? null
          : null;
        throwIfAborted(ctx.signal);

        // 8. Atomic Stage 01 DB persistence (Strict Curate-First: zero writes to Stage 02/03 tables)
        await ctx.db.transaction(async (tx) => {
          throwIfAborted(ctx.signal);
          await tx.execute(sql`LOCK TABLE sources, source_anchors, data_slices, project_themes IN SHARE ROW EXCLUSIVE MODE`);
          const [liveProjectRows, liveGlobalSources, liveGlobalAnchors, liveGlobalSlices, liveProjectThemes] = await Promise.all([
            tx.select().from(schema.projects).where(eq(schema.projects.id, ctx.projectId)),
            tx.select({
              id: schema.sources.id, projectId: schema.sources.projectId, sortOrder: schema.sources.sortOrder,
              blobKey: schema.sources.blobKey, hasBlob: schema.sources.hasBlob, sizeBytes: schema.sources.sizeBytes,
              mediaUrl: schema.sources.mediaUrl, imageUrl: schema.sources.imageUrl,
              title: schema.sources.title, filename: schema.sources.filename, modality: schema.sources.modality,
              isStagedPreset: schema.sources.isStagedPreset, deletedAt: schema.sources.deletedAt, contentSha256: schema.sources.contentSha256,
              updatedAt: schema.sources.updatedAt,
            }).from(schema.sources),
            tx.select({ id: schema.sourceAnchors.id, projectId: schema.sourceAnchors.projectId, sourceId: schema.sourceAnchors.sourceId }).from(schema.sourceAnchors),
            tx.select({ id: schema.dataSlices.id, projectId: schema.dataSlices.projectId, sourceId: schema.dataSlices.sourceId, sortOrder: schema.dataSlices.sortOrder }).from(schema.dataSlices),
            tx.select({ id: schema.projectThemes.id, slug: schema.projectThemes.slug, sortOrder: schema.projectThemes.sortOrder })
              .from(schema.projectThemes).where(eq(schema.projectThemes.projectId, ctx.projectId)),
          ]);
          const liveProject = liveProjectRows[0];
          if (!liveProject) throw new ProjectNotFoundError(ctx.projectId);

          let liveExistingSource: (typeof liveGlobalSources)[number] | undefined;
          const liveSourceIds = new Set(liveGlobalSources.map((s) => s.id));
          if (requestedSourceId) {
            const owner = liveGlobalSources.find((s) => s.id === requestedSourceId);
            if (owner && owner.projectId !== ctx.projectId) throw new Error(`Source ID "${requestedSourceId}" already exists in another project ("${owner.projectId}").`);
            liveExistingSource = owner;
            finalSourceId = requestedSourceId;

            if (hadExistingSource) {
              if (!liveExistingSource) {
                throw new SourceTargetConflictError(requestedSourceId, 'SOURCE_DELETED_CONCURRENTLY');
              }
              if (liveExistingSource.deletedAt !== null) {
                throw new SourceTargetConflictError(requestedSourceId, 'SOURCE_DELETED_CONCURRENTLY');
              }
              const liveUpdatedAtMs = liveExistingSource.updatedAt ? new Date(liveExistingSource.updatedAt).getTime() : null;
              const liveContentSha256 = liveExistingSource.contentSha256 ?? null;
              const liveBlobKey = liveExistingSource.blobKey ?? null;
              if (
                liveUpdatedAtMs !== expectedUpdatedAtMs ||
                liveContentSha256 !== expectedContentSha256 ||
                liveBlobKey !== expectedBlobKey
              ) {
                throw new SourceTargetConflictError(requestedSourceId, 'SOURCE_MODIFIED_CONCURRENTLY');
              }
            }
          } else if (existingSource) {
            liveExistingSource = liveGlobalSources.find((s) => s.id === existingSource.id && s.projectId === ctx.projectId);
            finalSourceId = existingSource.id;
          } else {
            finalSourceId = sourceId;
          }

          // Lock-verified duplicate check & replace target re-verification (并发查重及替换锁内复核，失败保旧)
          const findLiveActiveDup = (excludeId: string | null) =>
            contentSha256
              ? liveGlobalSources.find(
                  (s) =>
                    s.projectId === ctx.projectId &&
                    !s.isStagedPreset &&
                    s.deletedAt === null &&
                    s.contentSha256 === contentSha256 &&
                    s.id !== excludeId,
                )
              : undefined;

          if (duplicatePolicy === 'replace') {
            if (liveExistingSource && liveExistingSource.deletedAt !== null) {
              // Target was concurrently soft-deleted; never overwrite a trashed row.
              const activeDup = findLiveActiveDup(liveExistingSource.id);
              if (activeDup) {
                liveExistingSource = activeDup;
                finalSourceId = activeDup.id;
              } else {
                liveExistingSource = undefined;
                finalSourceId = await allocateMonotonicSourceId(tx, liveSourceIds);
              }
            } else if (!liveExistingSource && contentSha256) {
              const activeDup = findLiveActiveDup(null);
              if (activeDup) {
                liveExistingSource = activeDup;
                finalSourceId = activeDup.id;
              }
            }
          } else if (duplicatePolicy === 'reject' && contentSha256 && !requestedSourceId) {
            const activeDup = findLiveActiveDup(liveExistingSource?.id ?? null);
            if (activeDup) {
              const dupSliceCount = liveGlobalSlices.filter((sl) => sl.projectId === ctx.projectId && sl.sourceId === activeDup.id).length;
              throw new DuplicateSourceError(
                {
                  id: activeDup.id,
                  title: activeDup.title,
                  filename: activeDup.filename,
                  modality: activeDup.modality,
                  sliceCount: dupSliceCount,
                },
                contentSha256,
              );
            }
          }

          // Allocate monotonic non-reused SRC-* ID for brand-new inserts (after duplicate rejection check).
          if (!requestedSourceId && !liveExistingSource) {
            finalSourceId = await allocateMonotonicSourceId(tx, liveSourceIds);
          }

          liveSourceIds.add(finalSourceId);
          committedPreviousBlobKey = liveExistingSource?.blobKey ?? previousBlobKey;

          const committedHasBlob = Boolean((!hasFreshInline && !hasFreshNoteOnly && liveExistingSource?.hasBlob) || resolvedBlobKey);
          const committedSizeBytes = buffer?.byteLength ?? (hasFreshInline || hasFreshNoteOnly ? null : (liveExistingSource?.sizeBytes ?? sizeBytes));
          const committedMediaUrl = committedHasBlob
            ? `/api/projects/${encodeURIComponent(ctx.projectId)}/sources/${encodeURIComponent(finalSourceId)}/media`
            : hasFreshInline || hasFreshNoteOnly ? null : (liveExistingSource?.mediaUrl ?? null);
          const committedImageUrl = modality === 'image' ? (committedMediaUrl ?? (hasFreshInline || hasFreshNoteOnly ? null : (liveExistingSource?.imageUrl ?? null))) : null;

          const liveAnchorIds = new Set(liveGlobalAnchors.filter((a) => !(a.projectId === ctx.projectId && a.sourceId === finalSourceId)).map((a) => a.id));
          const anchorIdRemap = new Map<string, string>();
          committedAnchors = anchors.map((anc, idx) => {
            const cand = finalSourceId !== sourceId && anc.id.startsWith(`${sourceId}-`) ? `${finalSourceId}-${anc.id.slice(sourceId.length + 1)}` : anc.id;
            const nextId = dedupeAnchorId(cand, finalSourceId, liveAnchorIds, idx);
            if (nextId !== anc.id) anchorIdRemap.set(anc.id, nextId);
            return { ...anc, id: nextId };
          });

          const liveSliceIds = new Set(liveGlobalSlices.filter((s) => !(s.projectId === ctx.projectId && s.sourceId === finalSourceId)).map((s) => s.id));
          let liveNextSlice = Math.max(liveGlobalSlices.filter((s) => s.projectId === ctx.projectId && s.sourceId !== finalSourceId).length + 1, maxIdSuffix(liveSliceIds, 'SLC-') + 1);
          const committedSlices = preparedSlices.map((sl): PreparedSliceRecord => {
            let id = sl.id;
            if (liveSliceIds.has(id)) id = allocatePrefixedId(liveSliceIds, 'SLC-', liveNextSlice++);
            else liveSliceIds.add(id);
            return {
              ...sl, id,
              anchorId: anchorIdRemap.get(sl.anchorId) ?? sl.anchorId, regionId: sl.regionId ? (anchorIdRemap.get(sl.regionId) ?? sl.regionId) : null,
              keyframeId: sl.keyframeId ? (anchorIdRemap.get(sl.keyframeId) ?? sl.keyframeId) : null,
            };
          });

          const liveThemeSlugs = new Set(liveProjectThemes.map((t) => t.slug));
          committedCreatedThemes = candidateNewThemes.filter((t) => !liveThemeSlugs.has(t.slug));
          const nextSourceSort = liveGlobalSources.filter((s) => s.projectId === ctx.projectId).reduce((m, s) => Math.max(m, s.sortOrder), -1) + 1;
          const baseSliceSort = liveGlobalSlices.filter((s) => s.projectId === ctx.projectId && s.sourceId !== finalSourceId).reduce((m, s) => Math.max(m, s.sortOrder), -1) + 1;
          const baseThemeSort = liveProjectThemes.reduce((m, t) => Math.max(m, t.sortOrder), -1) + 1;

          const themeNote = committedCreatedThemes.length
            ? `, +${committedCreatedThemes.length} new theme${committedCreatedThemes.length === 1 ? '' : 's'}`
            : '';
          committedPageUpdate = {
            stage: 'sources',
            summary: `Ingested "${rawTitle}" into ${committedSlices.length} Stage 01 slice${committedSlices.length === 1 ? '' : 's'} (${committedAnchors.length} anchors${themeNote})`,
          };
          committedAssistantMessage = {
            id: `MSG-SLICE-${crypto.randomBytes(6).toString('hex')}`, role: 'agent', timestamp: formatHHMM(), stage: 'sources', text: [
              `Parsed **${rawTitle}** (\`${modality}\`) into **${committedAnchors.length}** granular anchors and **${committedSlices.length}** grounded Stage 01 slices.`,
              committedCreatedThemes.length
                ? `Added dynamic project theme${committedCreatedThemes.length === 1 ? '' : 's'}: ${committedCreatedThemes.map((t) => `**${t.label}** (\`${t.slug}\`)`).join(', ')}.`
                : 'Aligned slices with existing project themes.',
              'Curate-First gate active: Stage 02 ontology induction and Knowledge Graph extraction remain untouched until you review scope and trigger lens generation.',
            ].join(' '),
            actions: [
              { id: `act-inspect-${finalSourceId}`, label: `Inspect ${rawTitle}`, actionType: 'inspect_source', payload: finalSourceId },
              { id: 'act-goto-ontology', label: 'Review Stage 02 Ontology Gate', actionType: 'goto_stage', payload: 'ontology' },
            ],
            pageUpdate: committedPageUpdate,
          };

          const sourceFields = {
            title: rawTitle, filename: rawFilename, modality, mimeType: resolvedMimeType, blobKey: resolvedBlobKey,
            hasBlob: committedHasBlob, sizeBytes: committedSizeBytes, mediaUrl: committedMediaUrl, imageUrl: committedImageUrl,
            included: true, isStagedPreset: false, meta: parseResult.meta, summary: parseResult.summary,
            dateRecorded: parseResult.dateRecorded, durationSec: parseResult.durationSec, waveformJson: parseResult.waveform,
            ingestStatus: 'ready' as const, ingestError: null,
            contentSha256: contentSha256 ?? liveExistingSource?.contentSha256 ?? null,
            updatedAt: now,
          };
          if (liveExistingSource) {
            await tx.update(schema.sources).set(sourceFields).where(and(eq(schema.sources.projectId, ctx.projectId), eq(schema.sources.id, finalSourceId)));
            await tx.delete(schema.dataSlices).where(and(eq(schema.dataSlices.projectId, ctx.projectId), eq(schema.dataSlices.sourceId, finalSourceId)));
            await tx.delete(schema.sourceAnchors).where(and(eq(schema.sourceAnchors.projectId, ctx.projectId), eq(schema.sourceAnchors.sourceId, finalSourceId)));
          } else {
            await tx.insert(schema.sources).values({ id: finalSourceId, projectId: ctx.projectId, presetId: null, sortOrder: nextSourceSort, createdAt: now, ...sourceFields });
          }

          if (committedAnchors.length) {
            await insertInChunks(
              tx,
              schema.sourceAnchors,
              committedAnchors.map((anc) => ({
                id: anc.id, projectId: ctx.projectId, sourceId: finalSourceId, anchorKind: anc.anchorKind,
                pageNo: anc.pageNo, locator: sanitizeSlicerText(anc.locator), startSec: anc.startSec, endSec: anc.endSec,
                bboxJson: anc.bboxJson, speaker: anc.speaker ? sanitizeSlicerText(anc.speaker) : null, rawText: sanitizeSlicerText(anc.rawText),
                structuredPayloadJson: anc.structuredPayloadJson ? JSON.parse(sanitizeSlicerText(JSON.stringify(anc.structuredPayloadJson))) : null, sortOrder: anc.sortOrder, createdAt: now,
              })),
            );
          }
          for (let i = 0; i < committedCreatedThemes.length; i++) {
            const t = committedCreatedThemes[i]!;
            await tx.insert(schema.projectThemes)
              .values({
                id: t.id, projectId: ctx.projectId, slug: t.slug, label: t.label, takeaway: t.takeaway, description: t.description, origin: 'agent',
                sortOrder: baseThemeSort + i, createdAt: now, updatedAt: now,
              })
              .onConflictDoNothing({ target: [schema.projectThemes.projectId, schema.projectThemes.slug] });
          }
          if (committedSlices.length) {
            await insertInChunks(
              tx,
              schema.dataSlices,
              committedSlices.map((sl, idx) => ({
                id: sl.id, projectId: ctx.projectId, sourceId: finalSourceId, anchorId: sl.anchorId, method: sl.method, locator: sl.locator, headline: sl.headline, summary: sl.summary,
                fieldsJson: sl.fields, signals: sl.signals, themeIds: sl.themeSlugs, epistemicBoundary: sl.epistemicBoundary, rawQuote: sl.rawQuote, highlightSpan: sl.highlightSpan,
                audioRangeJson: sl.audioRangeJson, videoRangeJson: sl.videoRangeJson, regionId: sl.regionId, keyframeId: sl.keyframeId, focused: true, isStagedPreset: false, presetId: null,
                embedding: sliceEmbeddings[idx] ?? null, embeddingSpaceId: sliceEmbeddings[idx] ? embeddingSpaceId : null, sortOrder: baseSliceSort + idx, createdAt: now, updatedAt: now,
              })),
            );
          }

          const prevUi = liveProject.uiStateJson && typeof liveProject.uiStateJson === 'object' ? { ...liveProject.uiStateJson } : {};
          await tx.update(schema.projects).set({
            ...(resolvedEmbeddingModelId && embeddedSliceCount > 0 ? { embeddingModelId: resolvedEmbeddingModelId } : {}),
            uiStateJson: {
              ...prevUi, sourcesSubPage: modality, sourceFilterId: null, curateModalityFilter: null,
              curateContentCategoryFilter: null, curateSignalFilterId: null, activeSliceTheme: 'all',
              activeThemeSlug: 'all', highlightedSliceId: committedSlices[0]?.id ?? null, addSourceModalOpen: false,
              notice: committedPageUpdate.summary, seq: (typeof prevUi.seq === 'number' ? prevUi.seq : 1) + 1,
            },
            updatedAt: now,
          }).where(eq(schema.projects.id, ctx.projectId));

          const persistedMsgId = input.persistMessage ? await persistAgentMessage(tx, ctx.projectId, committedAssistantMessage, { stage: 'sources', createdAt: now }) : null;
          const anchorProv = committedAnchors[0]?.structuredPayloadJson?.parserProvenance;
          const outputMeta: Record<string, unknown> = {
            sourceId: finalSourceId, parserId: parseResult.parserId,
            parserProvenance: parseResult.provenance ?? (typeof anchorProv === 'string' ? anchorProv : null),
            rawProviderId: usedProviderId, anchorCount: committedAnchors.length, sliceCount: committedSlices.length,
            createdThemeSlugs: committedCreatedThemes.map((t) => t.slug), embeddedSliceCount,
            ...(parseResult.pdfExtractionStats ? { extraction: parseResult.pdfExtractionStats } : {}),
            synthesis: synthesisStats,
          };
          copyParserMeta(parseResult, outputMeta, 'output');
          const hadExtractionPartialFallback = Boolean(
            parseResult.pdfExtractionStats
            && (parseResult.pdfExtractionStats.locallyBackfilledPages.length > 0 || parseResult.pdfExtractionStats.failedPages.length > 0),
          );
          const hadSynthesisBackfill = Boolean(synthesisSlot && synthesisStats.backfilledSliceCount > 0);
          if (hadExtractionPartialFallback || hadSynthesisBackfill) {
            outputMeta.fallbackUsed = true;
            outputMeta.fallbackOccurred = true;
          }
          await recordSkillRun(tx, {
            id: `run-slicer-${crypto.randomUUID()}`, projectExists: true, projectId: ctx.projectId, skillName: 'multimodal-slicer', slot: 'multimodal_ingest', stage: 'sources',
            rawMessageId: persistedMsgId, rawProviderId: fkSafeProviderId, modelId: usedModelId, status: 'succeeded', skipFkCheck: true, startedAt, outputSummary: outputMeta,
            inputSummary: { sourceId: finalSourceId, title: rawTitle, filename: rawFilename, modality, mimeType: resolvedMimeType, isBinary, hasBlob: committedHasBlob },
          });

          // Final end-of-transaction abort check right before COMMIT so late cancels roll back cleanly.
          throwIfAborted(ctx.signal, 'Source ingestion cancelled before transaction commit.');
        });
      } catch (txErr) {
        if (newlyWrittenBlobKey) {
          const stillReferenced = await isBlobReferencedAnywhere(ctx.db, newlyWrittenBlobKey).catch(() => false);
          if (!stillReferenced) await cleanupBlobBestEffort(ctx.blobStorage, ctx.projectId, newlyWrittenBlobKey);
        }
        throw txErr;
      }

      if (committedPreviousBlobKey && committedPreviousBlobKey !== resolvedBlobKey) {
        const stillReferenced = await isBlobReferencedAnywhere(ctx.db, committedPreviousBlobKey);
        if (!stillReferenced) await cleanupBlobBestEffort(ctx.blobStorage, ctx.projectId, committedPreviousBlobKey);
      }

      const extStats = parseResult.pdfExtractionStats;
      const pagesSummary = extStats ? `${extStats.extractedPages}/${extStats.totalPages}` : 'n/a';
      const failedPagesSummary = extStats ? extStats.failedPages.length : 0;
      process.stderr.write(
        `[slicer] source=${finalSourceId} pages=${pagesSummary} failed=${failedPagesSummary} blocks=${committedAnchors.length} batches=${synthesisStats.batchesTotal} retried=${synthesisStats.batchesRetried} llm=${synthesisStats.llmSliceCount} backfilled=${synthesisStats.backfilledSliceCount}\n`,
      );

      // 9. Hydrate canonical StudioState outside transaction
      const workspace = await hydrateWorkspaceState(ctx.db, ctx.projectId);
      const hydratedSource = workspace.sources.find((s) => s.id === finalSourceId);
      if (!hydratedSource) throw new Error(`Failed to hydrate persisted source "${finalSourceId}".`);
      return {
        source: hydratedSource, slices: workspace.slices.filter((sl) => sl.sourceId === finalSourceId),
        createdThemes: committedCreatedThemes, anchorCount: committedAnchors.length, embeddedSliceCount,
        pageUpdate: committedPageUpdate, assistantMessage: committedAssistantMessage, workspace,
      };
    },
  };
}

export const multimodalSlicerSkill: SkillModule<MultimodalSlicerInput, MultimodalSlicerOutput> = createMultimodalSlicerSkill();

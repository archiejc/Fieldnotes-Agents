/**
 * Surface Sanitizer (`[P2-17]`):
 * Filters internal state-machine tokens, control markers, and harness artifacts
 * out of streaming deltas, final assistant messages, step labels, page summaries,
 * and persisted assistant text without mangling natural research prose.
 */

const INTERNAL_SURFACE_REPLACEMENTS: ReadonlyArray<{
  pattern: RegExp;
  replacement: string;
}> = [
  {
    pattern: /`?\.agents\/experiences\/[a-z0-9._/-]*EXPERIENCE\.md`?/gi,
    replacement: 'project domain note',
  },
  {
    pattern: /`?\.agents\/experiences\/INDEX\.md`?/gi,
    replacement: 'project domain index',
  },
  {
    pattern: /`?\bEXPERIENCE\.md\b`?/gi,
    replacement: 'domain note',
  },
  {
    pattern: /`?\bKEEP_BASE\b`?/g,
    replacement: 'current saved baseline',
  },
  {
    pattern: /`?\bUNSAFE\b`?/g,
    replacement: 'needs verification',
  },
  {
    pattern: /`?\bSurfaceSpec\b`?/gi,
    replacement: 'deliverable layout',
  },
  {
    pattern: /`?\bINV\/DOM\b`?/gi,
    replacement: 'workspace contract',
  },
  {
    pattern: /`?\bINV_DOM\b`?/gi,
    replacement: 'workspace contract',
  },
  {
    pattern: /`?\bautotrigger\b`?/gi,
    replacement: 'automatic trigger',
  },
  {
    pattern: /`?\bcitedNodeIds\b`?/gi,
    replacement: 'referenced graph concepts',
  },
  {
    pattern: /`?\buser_graph_overrides\b`?/gi,
    replacement: 'graph confirmation history',
  },
  {
    pattern: /`?\bconfounded\b`?/gi,
    replacement: 'mixed-factor',
  },
];

export const INTERNAL_SURFACE_LEAK_RE =
  /\b(?:KEEP_BASE|UNSAFE|EXPERIENCE\.md|SurfaceSpec|confounded|INV\/DOM|INV_DOM|autotrigger|citedNodeIds|user_graph_overrides)\b/i;

export function sanitizeResearcherSurfaceText(text: string): string {
  if (!text) return text;
  let cleaned = text;
  for (const rule of INTERNAL_SURFACE_REPLACEMENTS) {
    cleaned = cleaned.replace(rule.pattern, rule.replacement);
  }
  return cleaned;
}

const STREAM_HOLDBACK_CHARS = 48;

function adjustUtf16SplitIndex(text: string, desiredEnd: number): number {
  if (desiredEnd <= 0 || desiredEnd >= text.length) {
    return desiredEnd;
  }
  const prevCode = text.charCodeAt(desiredEnd - 1);
  const nextCode = text.charCodeAt(desiredEnd);
  if (prevCode >= 0xd800 && prevCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
    return desiredEnd - 1;
  }
  return desiredEnd;
}

export interface StreamingSurfaceSanitizer {
  push: (chunk: string) => void;
  flush: () => void;
}

/**
 * Sliding-window streaming delta filter:
 * Retains a 48-char tail across chunks so multi-chunk internal markers
 * (e.g. `KEEP` + `_BASE`, `cit` + `edNodeIds`, `EXPERI` + `ENCE.md`) are
 * caught cleanly before leaving the stream buffer.
 */
export function createStreamingSurfaceSanitizer(
  emitCleanDelta: ((delta: string) => void) | undefined,
): StreamingSurfaceSanitizer {
  let tailBuffer = '';

  return {
    push(chunk: string) {
      if (!emitCleanDelta || !chunk) return;
      tailBuffer += chunk;
      if (tailBuffer.length <= STREAM_HOLDBACK_CHARS) {
        return;
      }
      const cleaned = sanitizeResearcherSurfaceText(tailBuffer);
      if (cleaned.length <= STREAM_HOLDBACK_CHARS) {
        tailBuffer = cleaned;
        return;
      }
      const rawSplit = cleaned.length - STREAM_HOLDBACK_CHARS;
      const safeSplit = adjustUtf16SplitIndex(cleaned, rawSplit);
      if (safeSplit <= 0) {
        tailBuffer = cleaned;
        return;
      }
      const emitPart = cleaned.slice(0, safeSplit);
      tailBuffer = cleaned.slice(safeSplit);
      if (emitPart) {
        emitCleanDelta(emitPart);
      }
    },
    flush() {
      if (!emitCleanDelta || !tailBuffer) {
        tailBuffer = '';
        return;
      }
      const finalCleaned = sanitizeResearcherSurfaceText(tailBuffer);
      tailBuffer = '';
      if (finalCleaned) {
        emitCleanDelta(finalCleaned);
      }
    },
  };
}

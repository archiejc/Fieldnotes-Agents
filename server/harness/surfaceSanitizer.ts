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
    pattern: /`?\bCONFOUNDED\b`?/g,
    replacement: 'mixed-factor',
  },
  {
    pattern: /`\bconfounded\b`/gi,
    replacement: 'mixed-factor',
  },
  {
    pattern:
      /\b(verdict|status|outcome|decision|attribution|flag|gate|state|reason|classification|mode|tag|label)\s*[:=]\s*`?confounded`?\b/gi,
    replacement: '$1: mixed-factor',
  },
  {
    pattern: /\[`?confounded`?\]/gi,
    replacement: 'mixed-factor',
  },
  {
    pattern: /`\bunsafe\b`/gi,
    replacement: 'needs verification',
  },
  {
    pattern:
      /\b(verdict|status|outcome|decision|attribution|flag|gate|state|reason|classification|mode|tag|label)\s*[:=]\s*`?unsafe`?\b/gi,
    replacement: '$1: needs verification',
  },
  {
    pattern: /\[`?unsafe`?\]/gi,
    replacement: 'needs verification',
  },
  {
    pattern: /`?\bNO_ENTRY\b`?/g,
    replacement: 'no entry recorded',
  },
  {
    pattern: /`?\bcitedEdgeIds\b`?/g,
    replacement: 'cited links',
  },
];

export const INTERNAL_SURFACE_LEAK_RE =
  /(?:\b(?:KEEP_BASE|UNSAFE|CONFOUNDED|NO_ENTRY|INV\/DOM|INV_DOM)\b|\b(?:[Ss]urface[Ss]pec|EXPERIENCE\.md|experience\.md|[Aa]utotrigger|auto_trigger|citedNodeIds|citedEdgeIds|user_graph_overrides)\b|`\b(?:[Uu][Nn][Ss][Aa][Ff][Ee]|[Cc][Oo][Nn][Ff][Oo][Uu][Nn][Dd][Ee][Dd])\b`|\b(?:[Vv]erdict|[Ss]tatus|[Oo]utcome|[Dd]ecision|[Aa]ttribution|[Ff]lag|[Gg]ate|[Ss]tate|[Rr]eason|[Cc]lassification|[Mm]ode|[Tt]ag|[Ll]abel)\s*[:=]\s*`?(?:[Uu][Nn][Ss][Aa][Ff][Ee]|[Cc][Oo][Nn][Ff][Oo][Uu][Nn][Dd][Ee][Dd])`?\b|\[`?(?:[Uu][Nn][Ss][Aa][Ff][Ee]|[Cc][Oo][Nn][Ff][Oo][Uu][Nn][Dd][Ee][Dd])`?\])/;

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
function computeStreamingSafeSplit(buffer: string, holdbackChars: number): number {
  const baselineEnd = buffer.length - Math.max(0, holdbackChars);
  if (baselineEnd <= 0) return 0;

  let splitAt = baselineEnd;
  while (splitAt > 0 && /[A-Za-z0-9_./`:=-]/.test(buffer[splitAt - 1]!)) {
    splitAt -= 1;
  }

  const kvTailMatch =
    /\b(?:verdict|status|outcome|decision|attribution|flag|gate|state|reason|classification|mode|tag|label)\s*[:=]\s*`?[A-Za-z0-9_`'-]*$/i.exec(
      buffer.slice(0, splitAt),
    );
  if (kvTailMatch) {
    splitAt = kvTailMatch.index;
  }

  return Math.max(0, adjustUtf16SplitIndex(buffer, splitAt));
}

export function createStreamingSurfaceSanitizer(
  emitCleanDelta: ((delta: string) => void) | undefined,
): StreamingSurfaceSanitizer {
  let tailBuffer = '';

  return {
    push(chunk: string) {
      if (!emitCleanDelta || !chunk) return;
      tailBuffer += chunk;
      const splitAt = computeStreamingSafeSplit(tailBuffer, STREAM_HOLDBACK_CHARS);
      if (splitAt <= 0) {
        return;
      }
      const emitPart = sanitizeResearcherSurfaceText(tailBuffer.slice(0, splitAt));
      tailBuffer = tailBuffer.slice(splitAt);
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

export function sanitizeArtifactSurface<
  T extends {
    title?: string | null;
    subtitle?: string | null;
    markdownContent?: string | null;
    sections?: ReadonlyArray<{
      heading: string;
      takeaway?: string | null;
      body: string;
    }>;
    evidenceGaps?: ReadonlyArray<unknown> | null;
  },
>(artifact: T): T {
  return {
    ...artifact,
    ...(typeof artifact.title === 'string'
      ? { title: sanitizeResearcherSurfaceText(artifact.title) }
      : {}),
    ...(typeof artifact.subtitle === 'string'
      ? { subtitle: sanitizeResearcherSurfaceText(artifact.subtitle) }
      : {}),
    ...(typeof artifact.markdownContent === 'string'
      ? { markdownContent: sanitizeResearcherSurfaceText(artifact.markdownContent) }
      : {}),
    ...(Array.isArray(artifact.sections)
      ? {
          sections: artifact.sections.map((sec) => ({
            ...sec,
            heading: sanitizeResearcherSurfaceText(sec.heading),
            ...(typeof sec.takeaway === 'string'
              ? { takeaway: sanitizeResearcherSurfaceText(sec.takeaway) }
              : {}),
            body: sanitizeResearcherSurfaceText(sec.body),
          })),
        }
      : {}),
    ...(Array.isArray(artifact.evidenceGaps)
      ? {
          evidenceGaps: artifact.evidenceGaps.map((gap) =>
            gap && typeof gap === 'object'
              ? {
                  ...(gap as Record<string, unknown>),
                  ...(typeof (gap as { label?: unknown }).label === 'string'
                    ? {
                        label: sanitizeResearcherSurfaceText(
                          (gap as { label: string }).label,
                        ),
                      }
                    : {}),
                  ...(typeof (gap as { detail?: unknown }).detail === 'string'
                    ? {
                        detail: sanitizeResearcherSurfaceText(
                          (gap as { detail: string }).detail,
                        ),
                      }
                    : {}),
                }
              : gap,
          ),
        }
      : {}),
  } as T;
}

export function sanitizeWorkspaceSurface<
  T extends {
    generatedArtifact?: Parameters<typeof sanitizeArtifactSurface>[0] | null;
    artifactHistory?: ReadonlyArray<Parameters<typeof sanitizeArtifactSurface>[0]>;
    messages?: ReadonlyArray<{
      text?: string;
      pageUpdate?: { summary?: string };
      artifact?: Parameters<typeof sanitizeArtifactSurface>[0];
      artifactMarkdown?: string | null;
    }>;
  },
>(workspace: T): T {
  return {
    ...workspace,
    ...(workspace.generatedArtifact
      ? { generatedArtifact: sanitizeArtifactSurface(workspace.generatedArtifact) }
      : {}),
    ...(Array.isArray(workspace.artifactHistory)
      ? {
          artifactHistory: workspace.artifactHistory.map((item) =>
            sanitizeArtifactSurface(item),
          ),
        }
      : {}),
    ...(Array.isArray(workspace.messages)
      ? {
          messages: workspace.messages.map((msg) => ({
            ...msg,
            ...(typeof msg.text === 'string'
              ? { text: sanitizeResearcherSurfaceText(msg.text) }
              : {}),
            ...(msg.pageUpdate && typeof msg.pageUpdate.summary === 'string'
              ? {
                  pageUpdate: {
                    ...msg.pageUpdate,
                    summary: sanitizeResearcherSurfaceText(msg.pageUpdate.summary),
                  },
                }
              : {}),
            ...(msg.artifact ? { artifact: sanitizeArtifactSurface(msg.artifact) } : {}),
            ...(typeof msg.artifactMarkdown === 'string'
              ? { artifactMarkdown: sanitizeResearcherSurfaceText(msg.artifactMarkdown) }
              : {}),
          })),
        }
      : {}),
  } as T;
}

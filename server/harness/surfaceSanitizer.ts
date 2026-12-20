/**
 * Surface Sanitizer (`[P2-17]`): filters internal state-machine tokens and harness
 * artifacts out of streaming deltas, messages, and deliverables without mangling prose.
 */

const INTERNAL_SURFACE_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/`?\.agents\/experiences\/[a-z0-9._/-]*EXPERIENCE\.md`?/gi, 'project domain note'],
  [/`?\.agents\/experiences\/INDEX\.md`?/gi, 'project domain index'],
  [/`?\bEXPERIENCE\.md\b`?/gi, 'domain note'],
  [/`?\bKEEP_BASE\b`?/g, 'current saved baseline'],
  [/`?\bUNSAFE\b`?/g, 'needs verification'],
  [/`?\bSurfaceSpec\b`?/gi, 'deliverable layout'],
  [/`?\bINV\/DOM\b`?/gi, 'workspace contract'],
  [/`?\bINV_DOM\b`?/gi, 'workspace contract'],
  [/`?\bautotrigger\b`?/gi, 'automatic trigger'],
  [/`?\bcitedNodeIds\b`?/gi, 'referenced graph concepts'],
  [/`?\buser_graph_overrides\b`?/gi, 'graph confirmation history'],
  [/`?\bCONFOUNDED\b`?/g, 'mixed-factor'],
  [/`\bconfounded\b`/gi, 'mixed-factor'],
  [/\b(verdict|status|outcome|decision|attribution|flag|gate|state|reason|classification|mode|tag|label)\s*[:=]\s*`?confounded`?\b/gi, '$1: mixed-factor'],
  [/\[`?confounded`?\]/gi, 'mixed-factor'],
  [/`\bunsafe\b`/gi, 'needs verification'],
  [/\b(verdict|status|outcome|decision|attribution|flag|gate|state|reason|classification|mode|tag|label)\s*[:=]\s*`?unsafe`?\b/gi, '$1: needs verification'],
  [/\[`?unsafe`?\]/gi, 'needs verification'],
  [/`?\bNO_ENTRY\b`?/g, 'no entry recorded'],
  [/`?\bcitedEdgeIds\b`?/g, 'cited links'],
];

export const INTERNAL_SURFACE_LEAK_RE =
  /(?:\b(?:KEEP_BASE|UNSAFE|CONFOUNDED|NO_ENTRY|INV\/DOM|INV_DOM)\b|\b(?:[Ss]urface[Ss]pec|EXPERIENCE\.md|experience\.md|[Aa]utotrigger|auto_trigger|citedNodeIds|citedEdgeIds|user_graph_overrides)\b|`\b(?:[Uu][Nn][Ss][Aa][Ff][Ee]|[Cc][Oo][Nn][Ff][Oo][Uu][Nn][Dd][Ee][Dd])\b`|\b(?:[Vv]erdict|[Ss]tatus|[Oo]utcome|[Dd]ecision|[Aa]ttribution|[Ff]lag|[Gg]ate|[Ss]tate|[Rr]eason|[Cc]lassification|[Mm]ode|[Tt]ag|[Ll]abel)\s*[:=]\s*`?(?:[Uu][Nn][Ss][Aa][Ff][Ee]|[Cc][Oo][Nn][Ff][Oo][Uu][Nn][Dd][Ee][Dd])`?\b|\[`?(?:[Uu][Nn][Ss][Aa][Ff][Ee]|[Cc][Oo][Nn][Ff][Oo][Uu][Nn][Dd][Ee][Dd])`?\])/;

export function sanitizeResearcherSurfaceText(text: string): string {
  if (!text) return text;
  let cleaned = text;
  for (const [pattern, replacement] of INTERNAL_SURFACE_REPLACEMENTS) {
    cleaned = cleaned.replace(pattern, replacement);
  }
  return cleaned;
}

const STREAM_HOLDBACK_CHARS = 48;

function adjustUtf16SplitIndex(text: string, desiredEnd: number): number {
  if (desiredEnd <= 0 || desiredEnd >= text.length) return desiredEnd;
  const prev = text.charCodeAt(desiredEnd - 1);
  const next = text.charCodeAt(desiredEnd);
  return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? desiredEnd - 1 : desiredEnd;
}

export interface StreamingSurfaceSanitizer {
  push: (chunk: string) => void;
  flush: () => void;
}

function computeStreamingSafeSplit(buffer: string, holdbackChars: number): number {
  let splitAt = buffer.length - Math.max(0, holdbackChars);
  if (splitAt <= 0) return 0;
  while (splitAt > 0 && /[A-Za-z0-9_./`:=-]/.test(buffer[splitAt - 1]!)) splitAt -= 1;
  const kvTailMatch =
    /\b(?:verdict|status|outcome|decision|attribution|flag|gate|state|reason|classification|mode|tag|label)\s*[:=]\s*`?[A-Za-z0-9_`'-]*$/i.exec(
      buffer.slice(0, splitAt),
    );
  if (kvTailMatch) splitAt = kvTailMatch.index;
  return Math.max(0, adjustUtf16SplitIndex(buffer, splitAt));
}

/** Sliding-window streaming delta filter retaining a 48-char tail across chunk boundaries. */
export function createStreamingSurfaceSanitizer(
  emitCleanDelta: ((delta: string) => void) | undefined,
): StreamingSurfaceSanitizer {
  let tailBuffer = '';
  return {
    push(chunk: string) {
      if (!emitCleanDelta || !chunk) return;
      tailBuffer += chunk;
      const splitAt = computeStreamingSafeSplit(tailBuffer, STREAM_HOLDBACK_CHARS);
      if (splitAt <= 0) return;
      const emitPart = sanitizeResearcherSurfaceText(tailBuffer.slice(0, splitAt));
      tailBuffer = tailBuffer.slice(splitAt);
      if (emitPart) emitCleanDelta(emitPart);
    },
    flush() {
      if (!emitCleanDelta || !tailBuffer) {
        tailBuffer = '';
        return;
      }
      const finalCleaned = sanitizeResearcherSurfaceText(tailBuffer);
      tailBuffer = '';
      if (finalCleaned) emitCleanDelta(finalCleaned);
    },
  };
}

const cleanOpt = (val: unknown) => (typeof val === 'string' ? sanitizeResearcherSurfaceText(val) : undefined);

export function sanitizeArtifactSurface<
  T extends {
    title?: string | null;
    subtitle?: string | null;
    markdownContent?: string | null;
    sections?: ReadonlyArray<{ heading: string; takeaway?: string | null; body: string }>;
    evidenceGaps?: ReadonlyArray<unknown> | null;
  },
>(artifact: T): T {
  return {
    ...artifact,
    ...(typeof artifact.title === 'string' ? { title: cleanOpt(artifact.title) } : {}),
    ...(typeof artifact.subtitle === 'string' ? { subtitle: cleanOpt(artifact.subtitle) } : {}),
    ...(typeof artifact.markdownContent === 'string' ? { markdownContent: cleanOpt(artifact.markdownContent) } : {}),
    ...(Array.isArray(artifact.sections)
      ? {
          sections: artifact.sections.map((sec) => ({
            ...sec,
            heading: sanitizeResearcherSurfaceText(sec.heading),
            ...(typeof sec.takeaway === 'string' ? { takeaway: cleanOpt(sec.takeaway) } : {}),
            body: sanitizeResearcherSurfaceText(sec.body),
          })),
        }
      : {}),
    ...(Array.isArray(artifact.evidenceGaps)
      ? {
          evidenceGaps: artifact.evidenceGaps.map((gap) => {
            if (!gap || typeof gap !== 'object') return gap;
            const g = gap as Record<string, unknown>;
            return {
              ...g,
              ...(typeof g.label === 'string' ? { label: cleanOpt(g.label) } : {}),
              ...(typeof g.detail === 'string' ? { detail: cleanOpt(g.detail) } : {}),
            };
          }),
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
    ...(workspace.generatedArtifact ? { generatedArtifact: sanitizeArtifactSurface(workspace.generatedArtifact) } : {}),
    ...(Array.isArray(workspace.artifactHistory)
      ? { artifactHistory: workspace.artifactHistory.map(sanitizeArtifactSurface) }
      : {}),
    ...(Array.isArray(workspace.messages)
      ? {
          messages: workspace.messages.map((msg) => ({
            ...msg,
            ...(typeof msg.text === 'string' ? { text: cleanOpt(msg.text) } : {}),
            ...(msg.pageUpdate && typeof msg.pageUpdate.summary === 'string'
              ? { pageUpdate: { ...msg.pageUpdate, summary: sanitizeResearcherSurfaceText(msg.pageUpdate.summary) } }
              : {}),
            ...(msg.artifact ? { artifact: sanitizeArtifactSurface(msg.artifact) } : {}),
            ...(typeof msg.artifactMarkdown === 'string' ? { artifactMarkdown: cleanOpt(msg.artifactMarkdown) } : {}),
          })),
        }
      : {}),
  } as T;
}

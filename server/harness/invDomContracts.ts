import type { StageId } from '../../src/domain/apiTypes';

export interface InvariantContractOptions {
  stage: StageId;
  hasColdStartOntology?: boolean;
  includeMcpBoundary?: boolean;
  maxStageAttempts?: number;
}

export interface DomainProtocolOptions {
  stage: StageId;
  taskKind?: 'kg_extraction' | 'synthesis' | 'governance' | 'audit' | 'general';
  hypothesisPriorsBlock?: string | null;
}

/**
 * Decoupled Invariant Contract (`INV`): workflow execution rules, tool-use boundaries,
 * evidence integrity, bounded retry limits, and non-destructive baseline fallback (`KEEP_BASE`).
 * Zero domain-specific assumptions and zero prohibited meta-prompt vocabulary.
 */
export function buildInvariantContractPrompt(
  options: InvariantContractOptions,
): string {
  const maxAttempts = options.maxStageAttempts ?? 2;
  return [
    '### INV — Execution & Tool Invariants',
    '- Grounded Evidence Only: Cite ONLY existing node, edge, and slice IDs (`[SLC-*]`) present in the active workspace payload. Never emit placeholders (`TODO`, `TBD`), empty sections, or dangling references.',
    '- Anti-Laundering Rule: Combining or merging edits never validates unsupported modifications; every retained change must independently provide verified workspace evidence.',
    '- Capability Honesty: If an action is unsupported or lacks a matching tool, state the limitation directly; never pretend it succeeded.',
    '- No False Completion: Never claim a change was completed unless a write tool executed and committed in this turn.',
    '- Persistence Guards: Respect Curate-First (no ontology/KG writes with 0 focused slices) and immutable `user_graph_overrides` locks (never revive deleted edges or split merged nodes).',
    ...(options.includeMcpBoundary
      ? [
          '- Closed-World Tool Boundary: Use ONLY the attached `fieldnotes` MCP tools (`run_curation_scoper`, `run_ontology_architect`, `run_kg_extractor_resolver`, `run_epistemic_auditor`, `run_graph_curator`, `run_grounded_synthesizer`, `switch_research_lens`, `inspect_workspace`, `find_duplicate_sources`, `delete_source`, `restore_source`). Never invoke external connectors, shell actions, or interactive approval prompts.',
        ]
      : []),
    `- Bounded Retry & Safe Fallback: Cap stage retries at ${maxAttempts} attempt(s). If a candidate draft fails integrity checks (empty output, placeholder text, or dangling slice references), automatically retain KEEP_BASE without corrupting existing workspace deliverables.`,
  ].join('\n');
}

/**
 * Decoupled Domain Analysis Protocol (`DOM`): epistemological rules for the research domain
 * plus optional on-demand retrieved experience priors framed strictly as hypotheses.
 */
export function buildDomainProtocolPrompt(
  options: DomainProtocolOptions,
): string {
  const stageFocus =
    options.stage === 'sources' || options.taskKind === 'kg_extraction'
      ? 'Preserve multi-source coverage across active modalities (PDF tables/formulas, transcripts, audio/video segments, image regions) and anchor every entity mention to exact locators.'
      : options.stage === 'synthesis' || options.taskKind === 'synthesis'
        ? 'Synthesize balanced cross-source sections that explicitly distinguish solid `observed` facts from contested `tension` discrepancies and provisional `hypothesis` leads.'
        : 'Maintain clear epistemological boundaries between verified empirical observations, cross-source contradictions, and provisional causal leads.';

  return [
    '### DOM — Qualitative Research Domain Protocol',
    `- ${stageFocus}`,
    ...(options.hypothesisPriorsBlock?.trim()
      ? ['', options.hypothesisPriorsBlock.trim()]
      : []),
  ].join('\n');
}

export const SELECTION_META_PROMPT = {
  selection_lead:
    'Compare candidates strictly by deliverable completeness, structural integrity, and grounded excerpt provenance while ignoring execution step count or runtime overhead.',
  tie_breaker:
    'When two safe candidates satisfy all integrity checks equally well, preserve KEEP_BASE unless the new candidate adds verified multi-source coverage.',
} as const;

export const ATTRIBUTION_META_PROMPT = {
  post_hoc_rule:
    'Examine execution trace differences only after final selection. Record NO_ENTRY when KEEP_BASE wins or no single factor differs, mark multi-factor changes confounded, and record clean_win only on isolated single-factor verified improvement.',
} as const;

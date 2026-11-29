import {
  STAGED_PRESET_SOURCES,
  type AgentActionChip,
  type ArtifactKind,
  type DataSlice,
  type EntityColorKey,
  type EntityMention,
  type OntologyEntityType,
  type OntologyLensId,
  type OntologyRelationType,
  type ProjectSource,
  type SliceFocusThemeId,
  type SourceModality,
  type StageId,
  type TrustTier,
  type VerificationStatus,
} from './data';

export interface CanonicalGraphNode {
  id: string;
  name: string;
  entityTypeId: string;
  entityTypeName: string;
  color: EntityColorKey;
  modalities: SourceModality[];
  sourceIds: string[];
  sliceIds: string[];
  verifiedCount: number;
  suggestedCount: number;
  mentions: EntityMention[];
}

export interface DerivedGraphEdge {
  id: string;
  relationTypeId: string;
  relationName: string;
  relationLabel: string;
  fromNodeId: string;
  toNodeId: string;
  fromName: string;
  toName: string;
  sourceIds: string[];
  sliceIds: string[];
  evidenceNote: string;
  confidence: number;
  status: VerificationStatus;
  trustTier: TrustTier;
  judgmentReason?: string;
}

export interface DerivedKnowledgeGraph {
  nodes: CanonicalGraphNode[];
  edges: DerivedGraphEdge[];
}

export interface ArtifactSection {
  heading: string;
  /** Ultra-concise 1-line scannable takeaway shown by default */
  takeaway: string;
  /** Full grounded prose revealed inline on click */
  body: string;
  citedEdgeIds: string[];
  citedNodeIds: string[];
}

export interface EvidenceGapAction {
  id: string;
  label: string;
  detail: string;
  actionType: 'ingest_preset' | 'open_add_source' | 'review_lead';
  payload: string;
}

export interface GeneratedArtifact {
  kind: ArtifactKind;
  customPrompt?: string;
  title: string;
  subtitle: string;
  generatedAtVersion: number;
  groundedNodeCount: number;
  groundedEdgeCount: number;
  sections: ArtifactSection[];
  evidenceGaps: EvidenceGapAction[];
}

export interface StageNudge {
  id: string;
  stage: StageId;
  tone: 'info' | 'attention' | 'settled';
  summary: string;
  primaryAction?: AgentActionChip;
  secondaryAction?: AgentActionChip;
}

export interface SynthesisContext {
  kind: ArtifactKind;
  customPrompt?: string;
  schemaVersion: number;
  entityTypes: ReadonlyArray<OntologyEntityType>;
  sources: ReadonlyArray<ProjectSource>;
  verifiedGraph: DerivedKnowledgeGraph;
  pendingLeads: ReadonlyArray<DerivedGraphEdge>;
}

export interface NudgeContext {
  stage: StageId;
  ontologyColdStart: boolean;
  activeLensName: string;
  slices: ReadonlyArray<DataSlice>;
  sources: ReadonlyArray<ProjectSource>;
  verifiedGraph: DerivedKnowledgeGraph;
  fullGraph: DerivedKnowledgeGraph;
}

export interface ChatContext {
  stage: StageId;
  prompt: string;
  schemaVersion: number;
  entityTypes: ReadonlyArray<OntologyEntityType>;
  relationTypes: ReadonlyArray<OntologyRelationType>;
  slices: ReadonlyArray<DataSlice>;
  sources: ReadonlyArray<ProjectSource>;
  verifiedGraph: DerivedKnowledgeGraph;
  pendingLeads: ReadonlyArray<DerivedGraphEdge>;
  seq: number;
}

/**
 * Clean agent service boundary.
 * Currently backed by deterministic local simulation for instant UI/UX iteration;
 * ready to be swapped with server-side @google/genai endpoints without changing UI components.
 */
export interface FieldnotesAgentService {
  extractSliceSignals(
    title: string,
    rawContent: string,
  ): {
    signals: string[];
    themes: Array<Exclude<SliceFocusThemeId, 'all'>>;
    boundary: string;
  };
  computeStageNudge(ctx: NudgeContext): StageNudge | null;
  synthesizeDeliverable(ctx: SynthesisContext): GeneratedArtifact;
  replyToInvestigator(ctx: ChatContext): {
    replyText: string;
    actions: AgentActionChip[];
  };
}

function buildEvidenceGaps(
  sources: ReadonlyArray<ProjectSource>,
  verifiedGraph: DerivedKnowledgeGraph,
  pendingLeads: ReadonlyArray<DerivedGraphEdge>,
): EvidenceGapAction[] {
  const gaps: EvidenceGapAction[] = [];
  const existingSourceIds = new Set(sources.map((s) => s.id));

  if (pendingLeads.length > 0) {
    gaps.push({
      id: 'gap-pending-leads',
      label: `Review ${pendingLeads.length} pending ${pendingLeads.length === 1 ? 'lead' : 'leads'}`,
      detail: 'Unapproved leads are excluded from deliverables.',
      actionType: 'review_lead',
      payload: pendingLeads[0].id,
    });
  }

  const relayPreset = STAGED_PRESET_SOURCES.find((p) => p.presetId === 'PRESET-IMG-RELAY');
  if (relayPreset && !existingSourceIds.has(relayPreset.source.id)) {
    gaps.push({
      id: 'gap-relay-photo',
      label: 'R-04 Inspection Photo',
      detail: 'Confirm corroded contactor inside R-04.',
      actionType: 'ingest_preset',
      payload: relayPreset.presetId,
    });
  }

  const sensorPreset = STAGED_PRESET_SOURCES.find((p) => p.presetId === 'PRESET-PDF-SENSOR');
  if (sensorPreset && !existingSourceIds.has(sensorPreset.source.id)) {
    gaps.push({
      id: 'gap-footfall-sensor',
      label: 'Footfall Counter PDF',
      detail: 'Add corridor-wide post-21:00 counts.',
      actionType: 'ingest_preset',
      payload: sensorPreset.presetId,
    });
  }

  if (verifiedGraph.nodes.length > 0) {
    gaps.push({
      id: 'gap-custom-source',
      label: 'Custom Field Note',
      detail: 'Add new observation to Stage 01.',
      actionType: 'open_add_source',
      payload: 'modal',
    });
  }

  return gaps;
}

export const simulatedAgentService: FieldnotesAgentService = {
  extractSliceSignals(title, rawContent) {
    const combined = `${title} ${rawContent}`;
    const signals: string[] = [];

    if (/lamp\s*#?0?7|pole\s*#?0?7|light/i.test(combined)) signals.push('Lamp #07');
    if (/east\s+alley/i.test(combined)) signals.push('East Alley Junction');
    if (/r-04|relay/i.test(combined)) signals.push('Relay Cabinet R-04');
    if (/south\s+street/i.test(combined)) signals.push('South Street');
    if (/wo-612|work\s+order|ticket/i.test(combined)) signals.push('Work Order #WO-612');
    if (/dark|unlit|blackout|outage/i.test(combined)) signals.push('Post-Repair Darkness');
    if (/lin|resident|commuter|pedestrian/i.test(combined)) signals.push('Resident Lin');

    if (signals.length === 0) {
      const cleanTag = title.trim().slice(0, 28) || 'Field Observation';
      signals.push(cleanTag);
    }

    const themes: Array<Exclude<SliceFocusThemeId, 'all'>> = [];
    if (/dark|unlit|wo-612|contradict|outage/i.test(combined)) themes.push('contradiction');
    if (/street|walk|detour|pedestrian|route|footfall/i.test(combined)) themes.push('mobility');
    if (/lamp|07|relay|fuse|power|driver|contactor/i.test(combined)) themes.push('hardware');
    if (themes.length === 0) themes.push('hardware');

    return {
      signals,
      themes,
      boundary:
        'Local observation only; cross-source corroboration pending.',
    };
  },

  computeStageNudge(ctx) {
    const focusedSlices = ctx.slices.filter((sl) => sl.focused);
    const pendingLeads = ctx.fullGraph.edges.filter((e) => e.status === 'suggested');
    const contradictionSlices = ctx.slices.filter((sl) => sl.themes.includes('contradiction'));
    const allContradictionOnlyFocused =
      contradictionSlices.length > 0 &&
      ctx.slices.every((sl) => sl.focused === sl.themes.includes('contradiction'));

    if (ctx.stage === 'sources') {
      if (focusedSlices.length === 0) {
        return {
          id: 'nudge-sources-empty',
          stage: 'sources',
          tone: 'attention',
          summary: 'No slices in focus.',
          primaryAction: {
            id: 'nudge-act-all',
            label: `Restore all (${ctx.slices.length})`,
            actionType: 'focus_theme',
            payload: 'all',
          },
        };
      }

      if (!allContradictionOnlyFocused && contradictionSlices.length > 0) {
        return {
          id: 'nudge-sources-tension',
          stage: 'sources',
          tone: 'attention',
          summary: `${contradictionSlices.length} slices contradict #WO-612 across 4 modalities.`,
          primaryAction: {
            id: 'nudge-act-focus-tension',
            label: `Focus ${contradictionSlices.length} tension slices`,
            actionType: 'focus_theme',
            payload: 'contradiction',
          },
          secondaryAction: {
            id: 'nudge-act-goto-studio',
            label: 'Graph & Studio →',
            actionType: 'goto_stage',
            payload: 'studio',
          },
        };
      }

      return {
        id: 'nudge-sources-scoped',
        stage: 'sources',
        tone: 'settled',
        summary: `${focusedSlices.length} slices focused.`,
        primaryAction: {
          id: 'nudge-act-next-onto',
          label: 'Ontology',
          actionType: 'goto_stage',
          payload: 'ontology',
        },
        secondaryAction: {
          id: 'nudge-act-jump-studio',
          label: 'Graph & Studio →',
          actionType: 'goto_stage',
          payload: 'studio',
        },
      };
    }

    if (ctx.stage === 'ontology') {
      if (ctx.ontologyColdStart) {
        return {
          id: 'nudge-onto-cold',
          stage: 'ontology',
          tone: 'attention',
          summary: `Blank schema · ${focusedSlices.length} focused slices ready.`,
          primaryAction: {
            id: 'nudge-act-balanced',
            label: 'Apply Socio-Technical',
            actionType: 'apply_lens',
            payload: 'balanced',
          },
        };
      }

      return {
        id: 'nudge-onto-mapped',
        stage: 'ontology',
        tone: 'info',
        summary: `${ctx.verifiedGraph.edges.length} baseline links · ${pendingLeads.length} ${pendingLeads.length === 1 ? 'lead' : 'leads'} to judge.`,
        primaryAction: {
          id: 'nudge-act-open-studio',
          label: 'Open Graph & Studio →',
          actionType: 'goto_stage',
          payload: 'studio',
        },
      };
    }

    // stage === 'studio'
    if (pendingLeads.length > 0) {
      return {
        id: 'nudge-studio-leads',
        stage: 'studio',
        tone: 'attention',
        summary: `${pendingLeads.length} high-stakes ${pendingLeads.length === 1 ? 'lead needs' : 'leads need'} your call.`,
        primaryAction: {
          id: 'nudge-act-approve-all',
          label: `Approve all (${pendingLeads.length})`,
          actionType: 'approve_lead',
          payload: 'all',
        },
      };
    }

    const missingPreset = STAGED_PRESET_SOURCES.find(
      (p) => !ctx.sources.some((s) => s.id === p.source.id),
    );
    return {
      id: 'nudge-studio-settled',
      stage: 'studio',
      tone: 'settled',
      summary: `Graph settled · ${ctx.verifiedGraph.nodes.length} entities · ${ctx.verifiedGraph.edges.length} verified links.`,
      primaryAction: missingPreset
        ? {
            id: 'nudge-act-add-next',
            label: `+ ${missingPreset.source.modality === 'image' ? 'R-04 Photo' : 'Footfall PDF'}`,
            actionType: 'open_add_source',
            payload: missingPreset.presetId,
          }
        : undefined,
    };
  },

  synthesizeDeliverable(ctx) {
    const {
      kind,
      customPrompt,
      schemaVersion,
      entityTypes,
      sources,
      verifiedGraph,
      pendingLeads,
    } = ctx;
    const nodes = verifiedGraph.nodes;
    const edges = verifiedGraph.edges;
    const evidenceGaps = buildEvidenceGaps(sources, verifiedGraph, pendingLeads);

    const hasContradictionVerified = edges.some(
      (e) => e.relationName.includes('CONTRADICT') || e.relationName.includes('INVALIDATE'),
    );
    const hasRelayCauseVerified = edges.some((e) => e.fromNodeId === 'node-relay-r04');
    const hasFootfallSource = sources.some((s) => s.id === 'SRC-07' && s.included);
    const multiModalNodes = nodes.filter((n) => n.modalities.length >= 2);

    if (kind === 'custom' && customPrompt?.trim()) {
      const cleanPrompt = customPrompt.trim();
      const lower = cleanPrompt.toLowerCase();
      const isTimeline = /timeline|chrono|sequence|date/i.test(lower);
      const isMemo = /memo|email|mayor|city|stakeholder|letter|briefing/i.test(lower);

      return {
        kind: 'custom',
        customPrompt: cleanPrompt,
        title: isTimeline
          ? 'Verified Evidence Timeline'
          : isMemo
          ? 'Stakeholder Escalation Memo'
          : `Custom Brief · ${cleanPrompt.slice(0, 44)}${cleanPrompt.length > 44 ? '…' : ''}`,
        subtitle: `${nodes.length} verified entities · ${edges.length} verified links · v${schemaVersion}`,
        generatedAtVersion: schemaVersion,
        groundedNodeCount: nodes.length,
        groundedEdgeCount: edges.length,
        evidenceGaps,
        sections: isTimeline
          ? [
              {
                heading: 'June 12 · Daytime Closure',
                takeaway: '#WO-612 closed at 14:20 after daytime driver swap; no night check.',
                body: 'Municipal log (SRC-01) records Work Order #WO-612 closing at 14:20 after an internal power driver swap on Lamp #07 at East Alley Junction, with daytime bench continuity only.',
                citedNodeIds: ['node-wo-612', 'node-lamp-07'].filter((id) =>
                  nodes.some((n) => n.id === id),
                ),
                citedEdgeIds: edges.filter((e) => e.id === 'REL-02' || e.id === 'REL-01').map((e) => e.id),
              },
              {
                heading: 'June 16–18 · Night Outage',
                takeaway: hasContradictionVerified
                  ? 'Confirmed dark post-repair; pedestrians detour to South Street.'
                  : 'Baseline detours verified; June 18 conflict awaits graph approval.',
                body: hasContradictionVerified
                  ? 'Resident Lin (June 16) and on-site night patrol audio/photo (June 18, 22:15–22:17) confirm Lamp #07 stayed unlit post-repair, directly contradicting #WO-612 while pushing evening foot traffic onto South Street.'
                  : 'Verified baseline links document Resident Lin avoiding East Alley Junction after 21:00 in favor of South Street. Approve the dashed CONTRADICTS lead on the graph to lock the June 18 conflict into this timeline.',
                citedNodeIds: ['node-lin', 'node-east-alley', 'node-south-street', 'node-blackout'].filter(
                  (id) => nodes.some((n) => n.id === id),
                ),
                citedEdgeIds: edges
                  .filter((e) => ['REL-03', 'REL-04', 'REL-05'].includes(e.id))
                  .map((e) => e.id),
              },
              {
                heading: 'Diagnostic Horizon',
                takeaway: hasRelayCauseVerified
                  ? 'R-04 dusk relay verified as failure trigger.'
                  : 'R-04 root-cause link awaits graph approval.',
                body: hasRelayCauseVerified
                  ? 'Wall Relay Cabinet R-04 is verified as the upstream switching trigger causing nocturnal failure—shifting remediation from pole drivers to dusk contactor replacement.'
                  : 'Root-cause attribution to Wall Relay Cabinet R-04 currently remains a dashed lead awaiting your 1-click call on the graph.',
                citedNodeIds: ['node-relay-r04', 'node-blackout'].filter((id) =>
                  nodes.some((n) => n.id === id),
                ),
                citedEdgeIds: edges.filter((e) => e.id === 'REL-06' || e.id === 'REL-07').map((e) => e.id),
              },
            ]
          : [
              {
                heading: '1. Verified Findings',
                takeaway: `${edges.length} verified links grounded${hasFootfallSource ? ' · -62% alley / +48% South St' : ''}.`,
                body:
                  edges.length > 0
                    ? `Answering "${cleanPrompt}" strictly from verified KG triples: ${edges
                        .slice(0, 4)
                        .map((e) => `${e.fromName} ${e.relationLabel} ${e.toName}`)
                        .join('; ')}.${hasFootfallSource ? ' Quantitative infrared counts confirm a -62% night drop in East Alley alongside +48% spillover onto South Street.' : ''}`
                    : 'No verified KG links are currently active. Approve leads or adjust your slice focus and ontology first.',
                citedNodeIds: nodes.slice(0, 4).map((n) => n.id),
                citedEdgeIds: edges.slice(0, 4).map((e) => e.id),
              },
              {
                heading: '2. Epistemic Boundary',
                takeaway: hasContradictionVerified
                  ? '#WO-612 conflict verified; safe to cite.'
                  : 'Unverified dashed leads excluded from this brief.',
                body: hasContradictionVerified
                  ? 'The core administrative-vs-field contradiction (#WO-612 vs. Post-Repair Darkness) is human-verified and safe to cite externally.'
                  : 'Only routine baseline links are cited above. Unverified dashed leads on the graph (such as the #WO-612 contradiction or R-04 fault trigger) were intentionally excluded to prevent unsupported claims.',
                citedNodeIds: ['node-wo-612', 'node-blackout'].filter((id) =>
                  nodes.some((n) => n.id === id),
                ),
                citedEdgeIds: edges.filter((e) => e.id === 'REL-05' || e.id === 'REL-06').map((e) => e.id),
              },
              {
                heading: '3. Next Action',
                takeaway: hasRelayCauseVerified
                  ? 'Replace R-04 dusk contactor & require night sign-off.'
                  : 'Judge dashed leads or ingest R-04 photo.',
                body: hasRelayCauseVerified
                  ? 'Dispatch electrical maintenance specifically for the dusk photoresistor contactor inside Wall Relay Cabinet R-04, and require post-dusk luminance verification before closing tickets.'
                  : 'Review the remaining dashed lead(s) on the graph above or ingest the daytime R-04 cabinet photo to close the causal loop before distributing this memo.',
                citedNodeIds: ['node-relay-r04', 'node-lamp-07'].filter((id) =>
                  nodes.some((n) => n.id === id),
                ),
                citedEdgeIds: edges.filter((e) => e.id === 'REL-06' || e.id === 'REL-07').map((e) => e.id),
              },
            ],
      };
    }

    if (kind === 'framework') {
      return {
        kind: 'framework',
        title: 'Nighttime Mobility Research Framework',
        subtitle: `${nodes.length} verified entities · ${edges.length} verified links · v${schemaVersion}`,
        generatedAtVersion: schemaVersion,
        groundedNodeCount: nodes.length,
        groundedEdgeCount: edges.length,
        evidenceGaps,
        sections: [
          {
            heading: '1. Theoretical Constructs',
            takeaway: `${entityTypes.length} ontology dimensions · ${multiModalNodes.length} cross-modal anchors.`,
            body:
              entityTypes.length > 0
                ? `Active ontology establishes ${entityTypes.length} structural dimensions (${entityTypes
                    .map((e) => e.name)
                    .join(', ')}). Cross-modal resolution anchors ${
                    multiModalNodes.length
                  } shared nodes (${multiModalNodes.map((n) => n.name).join(', ') || 'Lamp #07'}) across documentary, acoustic, and visual evidence.`
                : 'No ontology entities are currently defined. Discover or apply a lens in Stage 02 to ground constructs.',
            citedNodeIds: nodes.slice(0, 3).map((n) => n.id),
            citedEdgeIds: edges.slice(0, 2).map((e) => e.id),
          },
          {
            heading: '2. Behavioral Mechanism',
            takeaway: hasContradictionVerified
              ? 'Daytime closure ≠ night safety → sustained South St detours.'
              : 'Detours to South St verified · #WO-612 conflict still pending.',
            body: hasContradictionVerified
              ? 'Verified KG triples demonstrate an "Administrative Closure vs. Lived Darkness" gap: daytime component swaps (Work Order #WO-612) fail to restore nighttime perceived safety when dusk control loops go untested, sustaining pedestrian detours toward commercial storefront spillover on South Street.'
              : 'Current verified baseline links confirm nighttime pedestrian rerouting away from East Alley Junction toward South Street alongside logged maintenance on Lamp #07. Note: The dashed contradiction lead between the June 18 patrol audio and #WO-612 is awaiting your call on the graph.',
            citedNodeIds: ['node-lin', 'node-east-alley', 'node-south-street'].filter((id) =>
              nodes.some((n) => n.id === id),
            ),
            citedEdgeIds: edges
              .filter((e) => ['REL-02', 'REL-03', 'REL-04', 'REL-05'].includes(e.id))
              .map((e) => e.id),
          },
          {
            heading: '3. Next Sampling Protocol',
            takeaway: hasRelayCauseVerified
              ? 'Pair post-21:00 lux metering with R-series latch checks.'
              : 'Approve R-04 causal lead or add inspection photo.',
            body: hasRelayCauseVerified
              ? 'Because Wall Relay Cabinet R-04 is verified in the KG as triggering the blackout, field sampling should pair post-21:00 lux metering with photoresistor latch diagnostics across all R-series cabinets.'
              : 'Approve the dashed Wall Relay Cabinet R-04 causal lead on the graph above—or ingest the daytime cabinet inspection photo—to complete the causal mechanism.',
            citedNodeIds: nodes
              .filter((n) => n.id === 'node-lamp-07' || n.id === 'node-relay-r04')
              .map((n) => n.id),
            citedEdgeIds: edges
              .filter((e) => e.id === 'REL-01' || e.id === 'REL-06' || e.id === 'REL-07')
              .map((e) => e.id),
          },
        ],
      };
    }

    if (kind === 'design') {
      return {
        kind: 'design',
        title: 'Lighting & Maintenance Redesign Brief',
        subtitle: `${edges.length} verified links · v${schemaVersion}`,
        generatedAtVersion: schemaVersion,
        groundedNodeCount: nodes.length,
        groundedEdgeCount: edges.length,
        evidenceGaps,
        sections: [
          {
            heading: 'A · Dusk-Verified Closure',
            takeaway: hasContradictionVerified
              ? 'Mandate post-dusk luminance check before closing tickets.'
              : 'Link #WO-612 sign-off to nighttime lamp confirmation.',
            body: hasContradictionVerified
              ? 'Replace daytime-only bench sign-off on tickets like #WO-612 with mandatory post-dusk luminaire telemetry or resident QR check-in before a ticket can transition to CLOSED.'
              : 'Link municipal work-order closure (#WO-612) to nighttime illumination confirmation at Lamp #07 so daytime bench tests cannot mask nocturnal outages.',
            citedNodeIds: ['node-wo-612', 'node-lamp-07'].filter((id) =>
              nodes.some((n) => n.id === id),
            ),
            citedEdgeIds: edges.filter((e) => e.id === 'REL-02' || e.id === 'REL-05').map((e) => e.id),
          },
          {
            heading: 'B · R-04 Contactor Retrofit',
            takeaway: hasRelayCauseVerified
              ? 'Retrofit solid-state photo-relay inside Cabinet R-04.'
              : 'Audit upstream R-04 hardware before swapping pole drivers.',
            body: hasRelayCauseVerified
              ? 'Verified acoustic & inspection triples isolate Wall Relay Cabinet R-04 dusk contactor chatter as the single point of failure; prioritize sealed solid-state photo-relays at East Alley Junction.'
              : 'Inspect upstream relay control hardware at East Alley Junction (currently a dashed lead on the graph) rather than repeatedly swapping Lamp #07 internal drivers.',
            citedNodeIds: ['node-lamp-07', 'node-east-alley', 'node-relay-r04'].filter((id) =>
              nodes.some((n) => n.id === id),
            ),
            citedEdgeIds: edges
              .filter((e) => e.id === 'REL-01' || e.id === 'REL-06' || e.id === 'REL-07')
              .map((e) => e.id),
          },
          {
            heading: 'C · South St Wayfinding',
            takeaway: 'Add low-glare bollards bridging East Alley to South Street.',
            body: 'Bridge the dark corner threshold between East Alley Junction and South Street commercial spillover with secondary low-glare pedestrian bollards.',
            citedNodeIds: ['node-east-alley', 'node-south-street'].filter((id) =>
              nodes.some((n) => n.id === id),
            ),
            citedEdgeIds: edges
              .filter((e) => e.id === 'REL-03' || e.id === 'REL-04' || e.id === 'REL-08')
              .map((e) => e.id),
          },
        ],
      };
    }

    return {
      kind: 'contradictions',
      title: 'Discrepancy & Blindspot Audit',
      subtitle: `${edges.length} verified links · v${schemaVersion}`,
      generatedAtVersion: schemaVersion,
      groundedNodeCount: nodes.length,
      groundedEdgeCount: edges.length,
      evidenceGaps,
      sections: [
        {
          heading: '01 · June 12 Log vs. Night Reality',
          takeaway: hasContradictionVerified
            ? 'CONFIRMED: June 16–18 evidence contradicts #WO-612 closure.'
            : 'UNVERIFIED LEAD: Approve REL-05 to lock #WO-612 conflict.',
          body: hasContradictionVerified
            ? 'CONFIRMED CONFLICT IN KG: Work Order #WO-612 claims Lamp #07 was repaired June 12, directly contradicted by verified Post-Repair Darkness observed on June 16 (Transcript) and June 18 (MP3 & Night Photo).'
            : 'UNVERIFIED LEAD: Work Order #WO-612 logs a June 12 fix on Lamp #07, while June 18 field audio reports Post-Repair Darkness. Click Approve on REL-05 (CONTRADICTS) on the graph above to lock this conflict into the KG.',
          citedNodeIds: ['node-wo-612', 'node-lamp-07', 'node-blackout'].filter((id) =>
            nodes.some((n) => n.id === id),
          ),
          citedEdgeIds: edges.filter((e) => e.id === 'REL-02' || e.id === 'REL-05').map((e) => e.id),
        },
        {
          heading: '02 · Pending Calls & Scope',
          takeaway: `${pendingLeads.length} pending ${pendingLeads.length === 1 ? 'lead' : 'leads'} · ${hasFootfallSource ? 'Footfall sensor grounded' : 'Missing corridor volume'}.`,
          body: `${
            pendingLeads.length > 0
              ? `There ${pendingLeads.length === 1 ? 'is 1 high-stakes lead' : `are ${pendingLeads.length} high-stakes leads`} waiting for your call on the graph.`
              : 'All high-stakes leads on the active graph have been adjudicated.'
          } ${
            hasFootfallSource
              ? 'Corridor-wide pedestrian volume is now grounded via the Footfall Counter PDF (-62% East Alley / +48% South Street).'
              : 'Resident Lin’s transcript captures individual avoidance, but neighborhood-wide volume still requires adding the Mobility Sensor PDF.'
          }`,
          citedNodeIds: ['node-lin', 'node-east-alley'].filter((id) =>
            nodes.some((n) => n.id === id),
          ),
          citedEdgeIds: edges.filter((e) => e.id === 'REL-03' || e.id === 'REL-08').map((e) => e.id),
        },
      ],
    };
  },

  replyToInvestigator(ctx) {
    const { prompt, seq, schemaVersion, entityTypes, pendingLeads, verifiedGraph } = ctx;
    const lower = prompt.toLowerCase();

    if (
      lower.includes('focus') ||
      lower.includes('slice') ||
      lower.includes('tension') ||
      lower.includes('signal')
    ) {
      return {
        replyText:
          '6 slices isolate the #WO-612 repair tension across PDF, transcript, audio, and photo.',
        actions: [
          {
            id: `ACT-${seq}-1`,
            label: 'Focus 6 Tension Slices',
            actionType: 'focus_theme',
            payload: 'contradiction',
          },
          {
            id: `ACT-${seq}-2`,
            label: 'Open MP3 Click (SLC-06)',
            actionType: 'inspect_slice',
            payload: 'SLC-06',
          },
        ],
      };
    }

    if (
      lower.includes('ontology') ||
      lower.includes('schema') ||
      lower.includes('lens') ||
      lower.includes('idea') ||
      lower.includes('start')
    ) {
      return {
        replyText:
          'Socio-Technical Lens (5E·6R) captures both South Street detours and the #WO-612 contradiction.',
        actions: [
          {
            id: `ACT-${seq}-1`,
            label: 'Apply Socio-Technical',
            actionType: 'apply_lens',
            payload: 'balanced' satisfies OntologyLensId,
          },
          {
            id: `ACT-${seq}-2`,
            label: 'Try Safety Lens',
            actionType: 'apply_lens',
            payload: 'safety' satisfies OntologyLensId,
          },
        ],
      };
    }

    if (
      lower.includes('contradict') ||
      lower.includes('mp3') ||
      lower.includes('why') ||
      lower.includes('dark') ||
      lower.includes('relay') ||
      lower.includes('r-04')
    ) {
      return {
        replyText:
          'PDF p.2 skips testing R-04 dusk switching (SLC-02); MP3 00:15–00:29 records R-04 clicking without latching (SLC-06).',
        actions: [
          {
            id: `ACT-${seq}-1`,
            label: 'Open SLC-06',
            actionType: 'inspect_slice',
            payload: 'SLC-06',
          },
          ...(pendingLeads.length > 0
            ? [
                {
                  id: `ACT-${seq}-2`,
                  label: `Approve ${pendingLeads.length} Leads`,
                  actionType: 'approve_lead' as const,
                  payload: 'all',
                },
              ]
            : []),
        ],
      };
    }

    if (
      lower.includes('missing') ||
      lower.includes('gap') ||
      lower.includes('blindspot') ||
      lower.includes('next')
    ) {
      return {
        replyText:
          'Two gaps remain: interior R-04 hardware proof and corridor-wide night footfall counts.',
        actions: [
          {
            id: `ACT-${seq}-1`,
            label: '+ R-04 Inspection Photo',
            actionType: 'open_add_source',
            payload: 'PRESET-IMG-RELAY',
          },
          {
            id: `ACT-${seq}-2`,
            label: '+ Footfall Counter PDF',
            actionType: 'open_add_source',
            payload: 'PRESET-PDF-SENSOR',
          },
        ],
      };
    }

    if (
      lower.includes('framework') ||
      lower.includes('design') ||
      lower.includes('report') ||
      lower.includes('brief') ||
      lower.includes('generate')
    ) {
      return {
        replyText: `Ready to synthesize strictly from ${verifiedGraph.nodes.length} verified entities and ${verifiedGraph.edges.length} links.`,
        actions: [
          {
            id: `ACT-${seq}-1`,
            label: 'Research Framework',
            actionType: 'generate_artifact',
            payload: 'framework',
          },
          {
            id: `ACT-${seq}-2`,
            label: 'Design Brief',
            actionType: 'generate_artifact',
            payload: 'design',
          },
        ],
      };
    }

    return {
      replyText: `Ontology v${schemaVersion} (${entityTypes.length} types): ${verifiedGraph.edges.length} verified links, ${pendingLeads.length} pending.`,
      actions: [
        {
          id: `ACT-${seq}-1`,
          label: 'Open Graph & Studio',
          actionType: 'goto_stage',
          payload: 'studio',
        },
        ...(pendingLeads.length > 0
          ? [
              {
                id: `ACT-${seq}-2`,
                label: `Approve ${pendingLeads.length} Leads`,
                actionType: 'approve_lead' as const,
                payload: 'all',
              },
            ]
          : [
              {
                id: `ACT-${seq}-2`,
                label: 'Discrepancy Audit',
                actionType: 'generate_artifact' as const,
                payload: 'contradictions',
              },
            ]),
      ],
    };
  },
};

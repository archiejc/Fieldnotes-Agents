import fs from 'node:fs';
import path from 'node:path';
import {
  ALL_TASK_MODEL_SLOTS,
  CASE_04_EXPECTED,
  CODEX_CLI_ELIGIBLE_SLOTS,
  createMp4Fixture,
  createPdfFixture,
  createPngFixture,
  createWavFixture,
  expect,
  test,
} from '../helpers/fixtures';

function collectFilesRecursively(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) {
    return [];
  }
  const results: string[] = [];
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

test.describe('Tier 1 Happy-Path — F07 to F11 Model Router, Onboarding, Parser & Stage 01 Skills', () => {
  // ==========================================================================
  // F07: Encrypted 4-Slot ModelRouter & Provider Adapters (6 tests)
  // ==========================================================================

  test('[F07] POST /api/models/providers and POST /api/models/bindings bind all 4 capability slots and report allSlotsConfigured: true', async ({
    mockLlm,
    spawnIsolatedServer,
  }) => {
    const srv = await spawnIsolatedServer({ omitCodexFromPath: true });
    const initial = await srv.api.getModelStatus();
    expect(initial.providers).toHaveLength(0);
    expect(initial.configured).toBe(false);
    expect(initial.allSlotsConfigured).toBe(false);

    const afterProvider = await srv.api.upsertProvider({
      kind: 'openai_compatible',
      label: 'Primary Research OpenAI Endpoint',
      baseUrl: mockLlm.baseUrl,
      apiKey: 'sk-four-slot-bind-test-9012',
      defaultModel: 'mock-fast-v1',
      enabled: true,
    });
    expect(afterProvider.providers.length).toBeGreaterThanOrEqual(1);
    const provider = afterProvider.providers.find(
      (p) => p.label === 'Primary Research OpenAI Endpoint',
    )!;
    expect(provider).toBeDefined();
    expect(provider.eligibleSlots).toEqual(expect.arrayContaining([...ALL_TASK_MODEL_SLOTS]));

    const bound = await srv.api.updateBindings({
      bindings: [
        { slot: 'multimodal_ingest', providerId: provider.id, modelId: 'mock-mm-v1' },
        { slot: 'fast_extract', providerId: provider.id, modelId: 'mock-fast-v1' },
        { slot: 'deep_reasoning', providerId: provider.id, modelId: 'mock-deep-v1' },
        { slot: 'embedding', providerId: provider.id, modelId: 'mock-embed-768' },
      ],
    });

    expect(bound.configured).toBe(true);
    expect(bound.allSlotsConfigured).toBe(true);
    expect(bound.slots.multimodal_ingest.modelId).toBe('mock-mm-v1');
    expect(bound.slots.fast_extract.modelId).toBe('mock-fast-v1');
    expect(bound.slots.deep_reasoning.modelId).toBe('mock-deep-v1');
    expect(bound.slots.embedding.modelId).toBe('mock-embed-768');
    for (const slot of ALL_TASK_MODEL_SLOTS) {
      expect(bound.slots[slot].configured).toBe(true);
      expect(bound.slots[slot].providerId).toBe(provider.id);
      expect(bound.slots[slot].providerKind).toBe('openai_compatible');
    }
  });

  test('[F07] masks API keys in GET /api/models/status (maskedApiKey) and encrypts secrets at rest in PGlite', async ({
    mockLlm,
    spawnIsolatedServer,
  }) => {
    const srv = await spawnIsolatedServer();
    const canarySecret = 'sk-ultra-secret-aes256gcm-canary-4242';

    const status = await srv.api.upsertProvider({
      kind: 'openai_compatible',
      label: 'Encrypted Secret Profile',
      baseUrl: mockLlm.baseUrl,
      apiKey: canarySecret,
      defaultModel: 'mock-fast-v1',
      enabled: true,
    });

    const serializedStatus = JSON.stringify(status);
    expect(serializedStatus).not.toContain(canarySecret);

    const profile = status.providers.find((p) => p.label === 'Encrypted Secret Profile')!;
    expect(profile.hasApiKey).toBe(true);
    expect(profile.maskedApiKey).toBeTruthy();
    expect(profile.maskedApiKey).not.toBe(canarySecret);
    expect(profile.maskedApiKey!.endsWith('4242')).toBe(true);

    // Verify plaintext secret is never stored unencrypted anywhere in PGlite heap/WAL files
    const pgFiles = collectFilesRecursively(srv.pgdataDir);
    expect(pgFiles.length).toBeGreaterThan(0);
    const canaryBytes = Buffer.from(canarySecret, 'utf-8');
    for (const file of pgFiles) {
      const buf = fs.readFileSync(file);
      expect(buf.indexOf(canaryBytes)).toBe(-1);
    }
  });

  test('[F07] executes Tier 1 strict json_schema structured generation and 768-d embedding requests against openai_compatible provider', async ({
    api,
    mockLlm,
  }) => {
    mockLlm.clearRequests();
    const created = await api.createProject({ title: 'OpenAI Structured & Embed Check' });
    const uploaded = await api.uploadSource(
      created.project.id,
      createPdfFixture({ title: 'Breaker Box #B14 Inspection' }),
    );
    expect(uploaded.slices.length).toBeGreaterThanOrEqual(1);

    const sse = await api.streamSidekick(created.project.id, {
      prompt: 'Focus slices mentioning Breaker Box #B14 hardware',
      stage: 'sources',
    });
    expect(sse.httpStatus).toBe(200);
    expect(sse.messageFinal).not.toBeNull();

    const requests = mockLlm.getRequests();
    const chatReqs = requests.filter((r) => r.kind === 'chat_completions');
    const embedReqs = requests.filter((r) => r.kind === 'embeddings');

    expect(chatReqs.length).toBeGreaterThanOrEqual(1);
    expect(chatReqs.every((r) => r.statusCode === 200)).toBe(true);
    expect(chatReqs.some((r) => r.responseFormatType === 'json_schema')).toBe(true);
    expect(embedReqs.length).toBeGreaterThanOrEqual(1);
    expect(embedReqs.every((r) => r.statusCode === 200)).toBe(true);
  });

  test('[F07] binds codex_cli provider to fast_extract and deep_reasoning and executes structured synthesis via codex exec --output-schema', async ({
    api,
    mockCodex,
  }) => {
    await api.seedCase04();
    mockCodex.setState({ installed: true, loggedIn: true, authMode: 'chatgpt' });
    mockCodex.clearInvocations();

    const currentStatus = await api.getModelStatus();
    const openAiProviderId = currentStatus.slots.multimodal_ingest.providerId!;

    const upserted = await api.upsertProvider({
      kind: 'codex_cli',
      label: 'Official Local Codex CLI',
      defaultModel: 'gpt-5-codex',
      enabled: true,
    });
    const codexProfile = upserted.providers.find((p) => p.kind === 'codex_cli')!;
    expect(codexProfile).toBeDefined();
    expect(codexProfile.eligibleSlots).toEqual([...CODEX_CLI_ELIGIBLE_SLOTS]);

    const updated = await api.updateBindings({
      bindings: [
        {
          slot: 'multimodal_ingest',
          providerId: openAiProviderId,
          modelId: 'mock-multimodal-v1',
        },
        { slot: 'fast_extract', providerId: codexProfile.id, modelId: 'gpt-5-codex' },
        { slot: 'deep_reasoning', providerId: codexProfile.id, modelId: 'gpt-5-codex' },
        { slot: 'embedding', providerId: openAiProviderId, modelId: 'mock-embed-768' },
      ],
    });
    expect(updated.slots.fast_extract.providerKind).toBe('codex_cli');
    expect(updated.slots.deep_reasoning.providerKind).toBe('codex_cli');

    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Synthesize a contradictions brief via local Codex subscription',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'contradictions',
      },
    });
    expect(sse.httpStatus).toBe(200);
    expect(sse.messageFinal?.message.artifact?.kind).toBe('contradictions');

    const execCalls = mockCodex
      .getInvocations()
      .filter((inv) => inv.subcommand === 'exec');
    expect(execCalls.length).toBeGreaterThanOrEqual(1);
    expect(execCalls[0].schemaPath).toBeTruthy();
  });

  test('[F07] persists encrypted provider profiles and 4-slot bindings across server.restart() with identical FIELDNOTES_MASTER_KEY', async ({
    mockLlm,
    spawnIsolatedServer,
  }) => {
    const customMasterKey =
      'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
    const srv = await spawnIsolatedServer({
      masterKey: customMasterKey,
    });
    await srv.configureWithMockLlm(mockLlm, {
      apiKey: 'sk-durable-restart-secret-8899',
      label: 'Durable Encrypted Provider',
    });

    await srv.restart();

    const afterRestartStatus = await srv.api.getModelStatus();
    expect(afterRestartStatus.configured).toBe(true);
    expect(afterRestartStatus.allSlotsConfigured).toBe(true);
    const prof = afterRestartStatus.providers.find(
      (p) => p.label === 'Durable Encrypted Provider',
    )!;
    expect(prof.hasApiKey).toBe(true);
    expect(prof.maskedApiKey!.endsWith('8899')).toBe(true);

    // Live upload proves decrypted key works against mockLlm after restart
    const proj = await srv.api.createProject({ title: 'Post-Restart Decryption Proof' });
    const uploadRes = await srv.api.uploadSource(proj.project.id, createPdfFixture());
    expect(uploadRes.slices.length).toBeGreaterThanOrEqual(1);
  });

  test('[F07] supports multi-provider hybrid routing (openai_compatible for multimodal/embedding + codex_cli for text slots)', async ({
    api,
    mockLlm,
    mockCodex,
  }) => {
    mockCodex.setState({ installed: true, loggedIn: true, authMode: 'chatgpt' });
    mockCodex.clearInvocations();
    mockLlm.clearRequests();

    const baseStatus = await api.getModelStatus();
    const openAiId = baseStatus.slots.multimodal_ingest.providerId!;

    const withCodex = await api.upsertProvider({
      kind: 'codex_cli',
      label: 'Hybrid Codex Slot Runner',
      defaultModel: 'codex-mini-latest',
      enabled: true,
      bindSlots: {
        fast_extract: 'codex-mini-latest',
        deep_reasoning: 'codex-mini-latest',
      },
    });
    expect(withCodex.slots.multimodal_ingest.providerId).toBe(openAiId);
    expect(withCodex.slots.embedding.providerId).toBe(openAiId);
    expect(withCodex.slots.fast_extract.providerKind).toBe('codex_cli');

    const proj = await api.createProject({ title: 'Hybrid Multi-Provider Project' });
    const wavUpload = await api.uploadSource(
      proj.project.id,
      createWavFixture({ filename: 'Hybrid_Audio.wav', durationSec: 8 }),
    );
    expect(wavUpload.slices.length).toBeGreaterThanOrEqual(1);

    const scoped = await api.streamSidekick(proj.project.id, {
      prompt: 'Focus audio slices mentioning Relay Cabinet R-04',
      stage: 'sources',
    });
    expect(scoped.httpStatus).toBe(200);
    expect(scoped.messageFinal).not.toBeNull();

    // Both mockLlm (multimodal + embeddings) and mockCodex (fast_extract) participated
    expect(mockLlm.getRequests().some((r) => r.kind === 'embeddings')).toBe(true);
    expect(
      mockCodex.getInvocations().some((inv) => inv.subcommand === 'exec'),
    ).toBe(true);
  });

  // ==========================================================================
  // F08: Skill 0: model-onboarding (6 tests)
  // ==========================================================================

  test('[F08] a clean boot without credentials configures only local embeddings and reports scrubbed environment flags', async ({
    spawnIsolatedServer,
  }) => {
    const cleanSrv = await spawnIsolatedServer({ omitCodexFromPath: true });
    const health = await cleanSrv.api.getHealth();
    expect(health.ok).toBe(true);
    expect(health.modelConfigured).toBe(false);

    const status = await cleanSrv.api.getModelStatus();
    expect(status.configured).toBe(false);
    expect(status.allSlotsConfigured).toBe(false);
    expect(status.envDetected).toEqual({
      geminiApiKey: false,
      openaiApiKey: false,
      vertexAdc: false,
    });
    expect(status.providers).toHaveLength(0);
    for (const slot of ALL_TASK_MODEL_SLOTS) {
      if (slot === 'embedding') {
        expect(status.slots[slot]).toMatchObject({
          configured: true,
          providerId: 'local:deterministic',
          providerKind: 'local_deterministic',
          modelId: 'deterministic-hash-768',
        });
      } else {
        expect(status.slots[slot].configured).toBe(false);
        expect(status.slots[slot].providerId).toBeNull();
      }
    }
  });

  test('[F08] exposes Google Clause 6 agy OAuth warning and recommends host CLIs, AI Studio, Vertex ADC, and Cloud Credits', async ({
    api,
  }) => {
    const status = await api.getModelStatus();
    const notice = status.complianceNotice;

    expect(notice.headline.length).toBeGreaterThan(5);
    expect(notice.summary.length).toBeGreaterThan(15);
    const combinedWarning = `${notice.headline} ${notice.summary} ${notice.prohibitedChannelWarning}`;
    expect(combinedWarning).toMatch(/Clause 6/i);
    expect(combinedWarning).toMatch(/agy/i);
    expect(combinedWarning).toMatch(/oauth/i);
    expect(combinedWarning).toMatch(/suspend|suspension|ban|prohibit|封号|禁止|严禁/i);

    expect(notice.recommendedChannels.length).toBeGreaterThanOrEqual(3);
    const joinedChannels = notice.recommendedChannels.join(' | ');
    expect(joinedChannels).toMatch(/AI Studio/i);
    expect(joinedChannels).toMatch(/Vertex/i);
    expect(joinedChannels).toMatch(/Official Host CLI Harnesses/i);
    expect(notice.prohibitedChannelWarning).toContain('Google Cloud Credits');
  });

  test('[F08] GET /api/models/codex-status probes local codex login status across chatgpt and api_key authentication modes', async ({
    api,
    mockCodex,
  }) => {
    mockCodex.setState({ installed: true, loggedIn: true, authMode: 'chatgpt' });
    const chatgptStatus = await api.getCodexStatus();
    expect(chatgptStatus.installed).toBe(true);
    expect(chatgptStatus.loggedIn).toBe(true);
    expect(chatgptStatus.authMode).toBe('chatgpt');
    expect(chatgptStatus.eligibleSlots).toEqual(['fast_extract', 'deep_reasoning']);
    expect(chatgptStatus.statusText.toLowerCase()).toContain('chatgpt');

    mockCodex.setState({ installed: true, loggedIn: true, authMode: 'api_key' });
    const apiKeyStatus = await api.getCodexStatus();
    expect(apiKeyStatus.installed).toBe(true);
    expect(apiKeyStatus.loggedIn).toBe(true);
    expect(apiKeyStatus.authMode).toBe('api_key');
  });

  test('[F08] POST /api/models/test validates OpenAI-compatible baseURL connectivity and returns latencyMs plus detectedModels', async ({
    api,
    mockLlm,
  }) => {
    const probe = await api.testProvider({
      kind: 'openai_compatible',
      baseUrl: mockLlm.baseUrl,
      apiKey: 'sk-connectivity-probe-1234',
      modelId: 'mock-fast-v1',
      slot: 'fast_extract',
    });

    expect(probe.ok).toBe(true);
    expect(typeof probe.latencyMs).toBe('number');
    expect(probe.latencyMs).toBeGreaterThanOrEqual(0);
    expect(probe.message.length).toBeGreaterThan(0);
    expect(probe.detectedModels).toBeDefined();
    expect(probe.detectedModels).toContain('mock-fast-v1');
  });

  test('[F08] Sidekick chat prompts "配置模型" and "model setup" route to Skill 0 and emit modelSetupCard: true with modelStatus', async ({
    api,
  }) => {
    await api.seedCase04();
    const zhRun = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: '配置模型',
      stage: 'sources',
    });
    expect(zhRun.httpStatus).toBe(200);
    expect(zhRun.messageFinal?.message.modelSetupCard).toBe(true);
    expect(zhRun.messageFinal?.modelStatus?.complianceNotice).toBeDefined();

    const enRun = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Open model setup card',
      stage: 'sources',
    });
    expect(enRun.httpStatus).toBe(200);
    expect(enRun.messageFinal?.message.modelSetupCard).toBe(true);
    expect(enRun.messageFinal?.modelStatus?.slots.multimodal_ingest).toBeDefined();
  });

  test('[F08] explicitAction open_model_setup invokes Skill 0 with zero LLM calls even on an unconfigured server', async ({
    mockLlm,
    spawnIsolatedServer,
  }) => {
    const cleanSrv = await spawnIsolatedServer({ omitCodexFromPath: true });
    const { project } = await cleanSrv.api.createProject({ title: 'Model onboarding' });
    mockLlm.clearRequests();

    const sse = await cleanSrv.api.streamSidekick(project.id, {
      prompt: 'Configure model bindings',
      stage: 'sources',
      explicitAction: { kind: 'open_model_setup' },
    });

    expect(sse.httpStatus).toBe(200);
    expect(sse.messageFinal).not.toBeNull();
    expect(sse.messageFinal!.message.modelSetupCard).toBe(true);
    expect(sse.messageFinal!.modelStatus?.configured).toBe(false);
    expect(mockLlm.getRequests()).toHaveLength(0);
  });

  // ==========================================================================
  // F09: Pluggable ModalityParserAdapter (6 tests)
  // ==========================================================================

  test('[F09] PDF upload parses PP-Structure-ready paragraph, table (markdownTable), and formula (latex) sourceAnchors with pageNo', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'PDF ModalityParser Lab' });
    const pdf = createPdfFixture({
      filename: 'Grid_Lux_Audit_Report.pdf',
      title: 'Municipal Lighting Lux & Contactor Report',
      pageCount: 2,
    });
    const uploaded = await api.uploadSource(proj.project.id, pdf);
    expect(uploaded.source.modality).toBe('document');

    const bundle = await api.exportProject(proj.project.id);
    const pdfAnchors = bundle.sourceAnchors.filter(
      (a) => a.sourceId === uploaded.source.id,
    );
    expect(pdfAnchors.length).toBeGreaterThanOrEqual(3);

    const paragraphAnc = pdfAnchors.find((a) => a.anchorKind === 'paragraph');
    const tableAnc = pdfAnchors.find((a) => a.anchorKind === 'table');
    const formulaAnc = pdfAnchors.find((a) => a.anchorKind === 'formula');

    expect(paragraphAnc).toBeDefined();
    expect(paragraphAnc!.pageNo).toBeGreaterThanOrEqual(1);
    expect(paragraphAnc!.rawText.length).toBeGreaterThan(10);

    expect(tableAnc).toBeDefined();
    expect(tableAnc!.pageNo).toBeGreaterThanOrEqual(1);
    expect(tableAnc!.structuredPayload?.markdownTable).toContain('|');

    expect(formulaAnc).toBeDefined();
    expect(formulaAnc!.pageNo).toBeGreaterThanOrEqual(1);
    expect(formulaAnc!.structuredPayload?.latex).toBeTruthy();
  });

  test('[F09] WAV upload parses speaker_turn and audio_event (acousticEvent) anchors with valid [startSec, endSec] timestamps', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'WAV ModalityParser Lab' });
    const wav = createWavFixture({
      filename: 'Night_Patrol_Click_12s.wav',
      durationSec: 12,
    });
    const uploaded = await api.uploadSource(proj.project.id, wav);
    expect(uploaded.source.modality).toBe('audio');

    const bundle = await api.exportProject(proj.project.id);
    const audioAnchors = bundle.sourceAnchors.filter(
      (a) => a.sourceId === uploaded.source.id,
    );
    expect(audioAnchors.length).toBeGreaterThanOrEqual(2);

    const turnAnc = audioAnchors.find((a) => a.anchorKind === 'speaker_turn');
    const eventAnc = audioAnchors.find((a) => a.anchorKind === 'audio_event');

    expect(turnAnc).toBeDefined();
    expect(turnAnc!.speaker).toBeTruthy();
    expect(turnAnc!.startSec).not.toBeNull();
    expect(turnAnc!.endSec).not.toBeNull();
    expect(turnAnc!.endSec!).toBeGreaterThan(turnAnc!.startSec!);

    expect(eventAnc).toBeDefined();
    expect(eventAnc!.structuredPayload?.acousticEvent).toBeTruthy();
    expect(eventAnc!.endSec!).toBeGreaterThan(eventAnc!.startSec!);
  });

  test('[F09] PNG upload parses image_region sourceAnchors and source.regions with normalized 0..100 bounding boxes', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'PNG ModalityParser Lab' });
    const png = createPngFixture({ filename: 'Relay_Cabinet_CloseUp.png' });
    const uploaded = await api.uploadSource(proj.project.id, png);
    expect(uploaded.source.modality).toBe('image');
    expect(uploaded.source.regions).toBeDefined();
    expect(uploaded.source.regions!.length).toBeGreaterThanOrEqual(1);

    for (const reg of uploaded.source.regions!) {
      expect(reg.x).toBeGreaterThanOrEqual(0);
      expect(reg.y).toBeGreaterThanOrEqual(0);
      expect(reg.w).toBeGreaterThan(0);
      expect(reg.h).toBeGreaterThan(0);
      expect(reg.x + reg.w).toBeLessThanOrEqual(100);
      expect(reg.y + reg.h).toBeLessThanOrEqual(100);
    }

    const bundle = await api.exportProject(proj.project.id);
    const imgAnchors = bundle.sourceAnchors.filter(
      (a) => a.sourceId === uploaded.source.id && a.anchorKind === 'image_region',
    );
    expect(imgAnchors.length).toBeGreaterThanOrEqual(1);
    expect(imgAnchors[0].bbox).not.toBeNull();
  });

  test('[F09] MP4 upload parses video_keyframe anchors and source.keyframes with [startSec, endSec] intervals and scene labels', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'MP4 ModalityParser Lab' });
    const mp4 = createMp4Fixture({
      filename: 'East_Alley_Detour_12s.mp4',
      durationSec: 12,
    });
    const uploaded = await api.uploadSource(proj.project.id, mp4);
    expect(uploaded.source.modality).toBe('video');
    expect(uploaded.source.keyframes).toBeDefined();
    expect(uploaded.source.keyframes!.length).toBeGreaterThanOrEqual(1);
    expect(uploaded.source.keyframes![0].scene.length).toBeGreaterThan(0);

    const bundle = await api.exportProject(proj.project.id);
    const vidAnchors = bundle.sourceAnchors.filter(
      (a) => a.sourceId === uploaded.source.id && a.anchorKind === 'video_keyframe',
    );
    expect(vidAnchors.length).toBeGreaterThanOrEqual(1);
    for (const anc of vidAnchors) {
      expect(anc.startSec).not.toBeNull();
      expect(anc.endSec).not.toBeNull();
      expect(anc.endSec!).toBeGreaterThan(anc.startSec!);
      expect(anc.structuredPayload?.scene).toBeTruthy();
    }
  });

  test('[F09] POST /sources/note deterministically parses multi-paragraph and speaker-prefixed field notes into structured anchors', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Deterministic Note Parser Lab' });
    const res = await api.addNoteSource(proj.project.id, {
      title: 'Dusk Walk-Through Field Notes',
      modality: 'document',
      content:
        'Researcher: Arrived at Pole #07 at 21:40; street luminaire completely dark.\n\nResident Lin: After the rain on June 15, we heard clicking from Relay Cabinet R-04 and took South Street instead.',
    });

    expect(res.source.modality).toBe('document');
    expect(res.slices.length).toBeGreaterThanOrEqual(1);

    const bundle = await api.exportProject(proj.project.id);
    const noteAnchors = bundle.sourceAnchors.filter(
      (a) => a.sourceId === res.source.id,
    );
    expect(noteAnchors.length).toBeGreaterThanOrEqual(2);
    expect(
      noteAnchors.every(
        (a) => a.anchorKind === 'speaker_turn' || a.anchorKind === 'paragraph',
      ),
    ).toBe(true);
    expect(noteAnchors.some((a) => a.rawText.includes('Pole #07'))).toBe(true);
    expect(noteAnchors.some((a) => a.rawText.includes('Relay Cabinet R-04'))).toBe(true);
  });

  test('[F09] POST /sources/preset ingests Case #04 staged presets PRESET-IMG-RELAY (SRC-06) and PRESET-PDF-SENSOR (SRC-07) with rich anchors', async ({
    api,
  }) => {
    await api.seedCase04();
    const afterImg = await api.addPresetSource(CASE_04_EXPECTED.projectId, {
      presetId: 'PRESET-IMG-RELAY',
    });
    expect(afterImg.workspace.sources.map((s) => s.id)).toContain('SRC-06');
    expect(afterImg.workspace.slices.map((s) => s.id)).toEqual(
      expect.arrayContaining(['SLC-12', 'SLC-13']),
    );
    expect(afterImg.workspace.relations.map((r) => r.id)).toContain('REL-07');

    const afterPdf = await api.addPresetSource(CASE_04_EXPECTED.projectId, {
      presetId: 'PRESET-PDF-SENSOR',
    });
    expect(afterPdf.workspace.sources.map((s) => s.id)).toContain('SRC-07');
    expect(afterPdf.workspace.slices.map((s) => s.id)).toContain('SLC-14');
    expect(afterPdf.workspace.relations.map((r) => r.id)).toContain('REL-08');
    expect(afterPdf.workspace.sources).toHaveLength(7);
    expect(afterPdf.workspace.slices).toHaveLength(14);
  });

  // ==========================================================================
  // F10: Skill 1: multimodal-slicer (Curate-First) (6 tests)
  // ==========================================================================

  test('[F10] multimodal-slicer generates DataSlices with headline, summary, signals, themes, and non-empty epistemic boundary', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Slicer Epistemic Boundary Lab' });
    const res = await api.uploadSource(
      proj.project.id,
      createPdfFixture({ title: 'Relay Contactor Dossier #WO-612' }),
    );

    expect(res.slices.length).toBeGreaterThanOrEqual(1);
    for (const sl of res.slices) {
      expect(sl.id).toBeTruthy();
      expect(sl.sourceId).toBe(res.source.id);
      expect(sl.anchorId).toBeTruthy();
      expect(sl.locator.trim().length).toBeGreaterThan(0);
      expect(sl.headline.trim().length).toBeGreaterThan(5);
      expect(sl.summary.trim().length).toBeGreaterThan(10);
      expect(sl.signals.length).toBeGreaterThanOrEqual(1);
      expect(sl.themes.length).toBeGreaterThanOrEqual(1);
      // Epistemic boundary ("what it can prove vs cannot prove alone")
      expect(sl.boundary.trim().length).toBeGreaterThan(15);
      expect(sl.focused).toBe(true);
    }
  });

  test('[F10] links PDF, WAV, PNG, and MP4 slices to real modality-specific provenance locators (pageNo, audioRangeSec, regionId, videoRangeSec)', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Cross-Modal Provenance Slicer Lab' });

    const pdfUp = await api.uploadSource(proj.project.id, createPdfFixture());
    const wavUp = await api.uploadSource(proj.project.id, createWavFixture());
    const pngUp = await api.uploadSource(proj.project.id, createPngFixture());
    const mp4Up = await api.uploadSource(proj.project.id, createMp4Fixture());

    expect(pdfUp.slices.some((s) => (s.pageNo ?? 0) >= 1)).toBe(true);

    expect(
      wavUp.slices.some(
        (s) =>
          Array.isArray(s.audioRangeSec) &&
          s.audioRangeSec.length === 2 &&
          s.audioRangeSec[1] > s.audioRangeSec[0],
      ),
    ).toBe(true);

    expect(
      pngUp.slices.some((s) => Boolean(s.regionId) || s.locator.length > 0),
    ).toBe(true);

    expect(
      mp4Up.slices.some(
        (s) =>
          Array.isArray(s.videoRangeSec) &&
          s.videoRangeSec.length === 2 &&
          s.videoRangeSec[1] > s.videoRangeSec[0],
      ),
    ).toBe(true);
  });

  test('[F10] dynamically discovers and persists projectThemes (slug, label, takeaway, description) on a blank project', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Dynamic Theme Clustering Lab' });
    expect(proj.workspace.projectThemes ?? []).toHaveLength(0);

    const uploaded = await api.uploadSource(
      proj.project.id,
      createPdfFixture({ title: 'Substation Contactor & Closure Audit' }),
    );
    const themes = uploaded.workspace.projectThemes ?? [];
    expect(themes.length).toBeGreaterThanOrEqual(1);

    for (const t of themes) {
      expect(t.id).toBeTruthy();
      expect(t.slug.trim().length).toBeGreaterThan(0);
      expect(t.label.trim().length).toBeGreaterThan(0);
      expect(t.takeaway.trim().length).toBeGreaterThan(0);
    }

    const themeSlugs = new Set(themes.map((t) => t.slug));
    expect(
      uploaded.slices.some((sl) => sl.themes.some((slug) => themeSlugs.has(slug))),
    ).toBe(true);
  });

  test('[F10] hydrates hasBlob: true, mimeType, and Range-capable mediaUrl on uploaded audio and video sources', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Media Hydration Check' });
    const wav = createWavFixture({ filename: 'Acoustic_Sample.wav', durationSec: 6 });
    const mp4 = createMp4Fixture({ filename: 'Motion_Sample.mp4', durationSec: 6 });

    const wavRes = await api.uploadSource(proj.project.id, wav);
    const mp4Res = await api.uploadSource(proj.project.id, mp4);

    expect(wavRes.source.hasBlob).toBe(true);
    expect((wavRes.source.mimeType ?? '').toLowerCase()).toContain('audio/');
    expect(wavRes.source.mediaUrl).toBeTruthy();

    expect(mp4Res.source.hasBlob).toBe(true);
    expect((mp4Res.source.mimeType ?? '').toLowerCase()).toContain('video/mp4');
    expect(mp4Res.source.mediaUrl).toBeTruthy();

    const rangeCheck = await api.fetchSourceMedia(
      proj.project.id,
      mp4Res.source.id,
      'bytes=0-511',
    );
    expect(rangeCheck.status).toBe(206);
    expect(rangeCheck.contentLength).toBe(512);
  });

  test('[F10] strictly enforces Curate-First gate on upload: zero ontology lenses, entity types, canonical nodes, or KG edges created', async ({
    api,
    mockLlm,
  }) => {
    const proj = await api.createProject({ title: 'Strict Curate-First Single Upload' });
    mockLlm.clearRequests();

    const res = await api.uploadSource(
      proj.project.id,
      createPdfFixture({ title: 'Curate First Gate Proof' }),
    );

    expect(res.slices.length).toBeGreaterThanOrEqual(1);
    expect(res.workspace.stage).toBe('sources');
    expect(res.workspace.ontologyColdStart).toBe(true);
    expect(res.workspace.schemaVersion).toBe(0);
    expect(res.workspace.entityTypes).toHaveLength(0);
    expect(res.workspace.relationTypes).toHaveLength(0);
    expect(res.workspace.lenses ?? []).toHaveLength(0);
    expect(res.workspace.canonicalNodes ?? []).toHaveLength(0);
    expect(res.workspace.mentions).toHaveLength(0);
    expect(res.workspace.relations).toHaveLength(0);

    // Confirm zero ontology-architect or kg-extractor schema invocations fired
    const recordedSchemas = mockLlm
      .getRequests()
      .map((r) => (r.schemaName ?? '').toLowerCase());
    expect(recordedSchemas.some((s) => s.includes('ontology'))).toBe(false);
    expect(recordedSchemas.some((s) => s.includes('extractor'))).toBe(false);
  });

  test('[F10] preserves strict Curate-First gate across multi-file multimodal batch ingestion (PDF + WAV + PNG + Note)', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Curate-First Multi-Modal Batch' });

    await api.uploadSource(proj.project.id, createPdfFixture());
    await api.uploadSource(proj.project.id, createWavFixture({ durationSec: 6 }));
    await api.uploadSource(proj.project.id, createPngFixture());
    await api.addNoteSource(proj.project.id, {
      title: 'Field Researcher Walk Note',
      modality: 'document',
      content: 'Observed unlatched cabinet door on R-04 at 22:20.',
    });

    const bundle = await api.exportProject(proj.project.id);
    expect(bundle.sources).toHaveLength(4);
    expect(bundle.slices.length).toBeGreaterThanOrEqual(5);

    // Curate-First invariant: Stage 02/03 tables remain 100% empty until explicit Stage 02 trigger
    expect(bundle.project.ontologyColdStart).toBe(true);
    expect(bundle.ontologyPool.entityTypes).toHaveLength(0);
    expect(bundle.ontologyPool.relationTypes).toHaveLength(0);
    expect(bundle.ontologyPool.lenses).toHaveLength(0);
    expect(bundle.knowledgeGraph.canonicalNodes).toHaveLength(0);
    expect(bundle.knowledgeGraph.mentions).toHaveLength(0);
    expect(bundle.knowledgeGraph.relations).toHaveLength(0);
  });

  // ==========================================================================
  // F11: Skill 2: curation-scoper (6 tests)
  // ==========================================================================

  test('[F11] natural-language Stage 01 prompt scopes slices[].focused and synchronizes sources[].included', async ({
    api,
  }) => {
    await api.seedCase04();
    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Focus on hardware slices involving Wall Relay Cabinet R-04',
      stage: 'sources',
    });

    expect(sse.httpStatus).toBe(200);
    expect(sse.messageFinal).not.toBeNull();
    const ws = sse.messageFinal!.workspace;

    const focusedSlices = ws.slices.filter((sl) => sl.focused);
    expect(focusedSlices.length).toBeGreaterThanOrEqual(1);
    expect(focusedSlices.length).toBeLessThan(CASE_04_EXPECTED.counts.slices);

    for (const src of ws.sources) {
      const hasFocusedSlice = ws.slices.some(
        (sl) => sl.sourceId === src.id && sl.focused,
      );
      expect(src.included).toBe(hasFocusedSlice);
    }
  });

  test('[F11] hybrid pgvector semantic similarity scoping focuses electrical hardware slices while unfocusing unrelated orchard notes', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Hybrid Pgvector Semantic Scoper Lab' });

    const hw1 = await api.addNoteSource(proj.project.id, {
      title: 'Relay Contactor Inspection',
      modality: 'document',
      content:
        'Wall Relay Cabinet R-04 oxidized electrical contactor breaker voltage drop on Lamp #07.',
    });
    const hw2 = await api.addNoteSource(proj.project.id, {
      title: 'Luminaire Power Driver Log',
      modality: 'document',
      content:
        'Pole #07 LED power driver wiring circuit tested at dusk electrical grid junction.',
    });
    const ag1 = await api.addNoteSource(proj.project.id, {
      title: 'Orchard Irrigation Schedule',
      modality: 'document',
      content:
        'Orchard canopy drip irrigation soil moisture cultivar harvest fertilizer drought log.',
    });

    const sse = await api.streamSidekick(proj.project.id, {
      prompt: 'Focus semantically on electrical relay contactor and luminaire wiring faults',
      stage: 'sources',
    });
    expect(sse.httpStatus).toBe(200);
    const ws = sse.messageFinal!.workspace;

    const hwFocused = ws.slices.some(
      (sl) =>
        (sl.sourceId === hw1.source.id || sl.sourceId === hw2.source.id) && sl.focused,
    );
    const agSlices = ws.slices.filter((sl) => sl.sourceId === ag1.source.id);
    expect(hwFocused).toBe(true);
    expect(agSlices.every((sl) => !sl.focused)).toBe(true);
  });

  test('[F11] combines modality filter ("audio") with topic cues during conversational Stage 01 scoping', async ({
    api,
  }) => {
    await api.seedCase04();
    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Focus on R-04 relay audio',
      stage: 'sources',
    });

    expect(sse.httpStatus).toBe(200);
    const ws = sse.messageFinal!.workspace;
    const focused = ws.slices.filter((sl) => sl.focused);
    expect(focused.length).toBeGreaterThanOrEqual(1);
    expect(ws.curateModalityFilter).toBe('audio');
    expect(focused.every((sl) => sl.sourceId === 'SRC-03')).toBe(true);
    expect(focused.map((sl) => sl.id)).toContain('SLC-06');
  });

  test('[F11] emits SSE page_update event and persists PageUpdateNotice on AgentMessage for Stage 01', async ({
    api,
  }) => {
    await api.seedCase04();
    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Focus contradiction slices contrasting Work Order #WO-612 closure with night darkness',
      stage: 'sources',
    });

    expect(sse.httpStatus).toBe(200);
    expect(sse.pageUpdates.length).toBeGreaterThanOrEqual(1);
    expect(sse.pageUpdates[0].stage).toBe('sources');
    expect(sse.pageUpdates[0].summary.trim().length).toBeGreaterThan(0);

    expect(sse.messageFinal?.message.pageUpdate).toBeDefined();
    expect(sse.messageFinal?.message.pageUpdate?.stage).toBe('sources');
  });

  test('[F11] natural-language "Restore all slices" prompt resets curation filters and focuses all 11 Case #04 slices', async ({
    api,
  }) => {
    await api.seedCase04();
    const narrowed = await api.patchCuration(CASE_04_EXPECTED.projectId, {
      focusOnlySliceIds: ['SLC-01', 'SLC-06'],
      modalityFilter: 'document',
    });
    expect(narrowed.workspace.slices.filter((s) => s.focused)).toHaveLength(2);

    const restored = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Restore all slices and clear filters',
      stage: 'sources',
    });

    expect(restored.httpStatus).toBe(200);
    const ws = restored.messageFinal!.workspace;
    expect(ws.slices.filter((s) => s.focused)).toHaveLength(CASE_04_EXPECTED.counts.slices);
    expect(ws.sources.every((src) => src.included)).toBe(true);
    expect(ws.curateModalityFilter).toBeNull();
  });

  test('[F11] PATCH /api/projects/:projectId/curation supports toggleSliceId, focusOnlySliceIds, and focusAll with resetFilters', async ({
    api,
  }) => {
    await api.seedCase04();
    const toggled = await api.patchCuration(CASE_04_EXPECTED.projectId, {
      toggleSliceId: 'SLC-01',
    });
    expect(toggled.workspace.slices.find((s) => s.id === 'SLC-01')?.focused).toBe(false);
    expect(toggled.workspace.slices.filter((s) => s.focused)).toHaveLength(10);

    const audioOnly = await api.patchCuration(CASE_04_EXPECTED.projectId, {
      focusOnlySliceIds: ['SLC-05', 'SLC-06'],
      modalityFilter: 'audio',
    });
    expect(audioOnly.workspace.slices.filter((s) => s.focused).map((s) => s.id)).toEqual([
      'SLC-05',
      'SLC-06',
    ]);
    expect(audioOnly.workspace.sources.find((s) => s.id === 'SRC-03')?.included).toBe(true);
    expect(audioOnly.workspace.sources.find((s) => s.id === 'SRC-01')?.included).toBe(
      false,
    );

    const reset = await api.patchCuration(CASE_04_EXPECTED.projectId, {
      focusAll: true,
      resetFilters: true,
    });
    expect(reset.workspace.slices.every((s) => s.focused)).toBe(true);
    expect(reset.workspace.sources.every((s) => s.included)).toBe(true);
    expect(reset.workspace.curateModalityFilter).toBeNull();
  });
});

# HANDOFF — Agent Backend Implementation (for the next AI agent)

> M5 and M6 have been completed and accepted. See [PROJECT.md](PROJECT.md) for the final status and verification. The rest of this document records the original handoff checkpoint.

This branch contains the agent backend, database, skills, frontend integration and E2E test suite for Fieldnotes-Agents.
It was built by a multi-agent team. The team stopped on 2026-12-02 because quota ran out. **About 85–90% of the work is done.**
Continue from the checkpoint below. Do not redo completed milestones.

## Read these first (in order)
1. `docs/agent_backend_architecture.md` — the agreed architecture (8 locked-in decisions). This is the source of truth.
2. `PROJECT.md` — feature inventory F01–F24, the 19-table schema, the 8 skills, file ownership and the milestone table.
3. `TEST_INFRA.md` / `TEST_READY.md` — E2E infrastructure and the 320-spec Playwright suite (Tiers 1–4).
4. `docs/handoff/M5_SCOPE.md` and `docs/handoff/M5_DEAD_ENDS.md` — the M5 sign-off rule and what has already been tried.
5. `docs/handoff/ORIGINAL_REQUEST.md` — the user's original request log.

## Status at handoff
| Milestone | Scope | Status |
|---|---|---|
| M1 | DB (Drizzle + PGlite/pgvector, `pg` for cloud), blob storage with Range, Case #04 seeder, shared contracts (F01–F06) | DONE — 25/25 tests |
| M2 | 4-slot model router (gemini_api / vertex_adc / openai_compatible / codex_cli), modality parser, Skills 0–2 (F07–F11) | DONE — 26/26 tests |
| M3 | Skills 3–7: ontology lenses, KG extract/resolve, epistemic audit, graph curator, grounded synthesis plus citation validator (F12–F16) | DONE — 28/28 tests |
| M4 | Frontend integration: API/SSE client, media segment player, model setup card, all stage components (F17–F21) | DONE — 42/42 tests, `vite build` OK |
| E2E | 320 Playwright black-box specs, Tiers 1–4 (written, **not yet run against the full server**) | DONE (authored) |
| **M5** | `server/orchestrator/sidekickOrchestrator.ts` SSE router, skill registry, `server/routes/*`, unified Express+Vite server (F22–F23) | **IN PROGRESS — needs final verification** |
| **M6** | F24: run the E2E suite to 100% green, Tier 5 white-box hardening, whole-project audit | **NOT STARTED** |

Checked right after the team stopped: `npm test` → **107/107 pass**, `npx tsc --noEmit -p .` → exit 0.

> ⚠️ The last M5 worker (Round 17) edited `server/orchestrator/sidekickOrchestrator.ts` at about 04:46Z and was then stopped. Its edits pass all unit tests but were **never reviewed**. Review that file before signing off M5.

## Remaining work
### Step 1 — Sign off M5
- Round 17 aimed to fix the heuristic fallback intent classifier in `sidekickOrchestrator.ts`. The fixes were: left-hand command-head anchoring with negation/deliberative/wh-question guards, scope-stripped interrogatives, custom trailing lens modifiers and `把/将 <GraphNP> 确认`, compare/trace/validate/对比 symmetry, and a locative `报告中/里/内` guard. Details are in `docs/handoff/M5_DEAD_ENDS.md`.
- **Scope rule (decided by the user):** M5 passes when an independent audit is clean, all repo tests pass, and all functional/protocol checks pass (HTTP/REST/SSE/multipart/Range/security/concurrency). Esoteric natural-language phrasings against the *heuristic fallback* classifier do **not** block sign-off, because LLM routing is the primary path. Record them as known limitations.
- Blocking issues are functional, protocol, security, data-integrity, crash, ReDoS or regression bugs. Also blocking: a Curate-First violation that wrongly writes to the KG in a common case.
- After sign-off, mark M5 `DONE` in `PROJECT.md`.

### Step 2 — M6 (F24)
- **Phase 1:** run `npm run test:e2e`, which runs Playwright against the unified server started by `npm run dev`. Fix integration bugs until all 320 Tier 1–4 specs pass. Fix the app, not the tests. Only fix a spec if it contradicts the architecture doc.
- **Phase 2:** Tier 5 white-box adversarial hardening (challenge → fix → review), then a whole-project audit.
- **Final:** do an independent acceptance check against `docs/agent_backend_architecture.md` and every F01–F24 feature in `PROJECT.md`.

## Commands
```bash
npm install            # .npmrc sets allow-remote=all (needed for the PGlite WASM deps)
npm run dev            # unified Express + Vite server (server/index.ts), port 3000
npm test               # unit/integration tests (tsx --test), expected 107/107
npx tsc --noEmit -p .  # type check
npm run test:e2e       # Playwright E2E (Tiers 1–4)
npm run build          # vite build
```
Runtime data goes to `./.fieldnotes-data/` (gitignored). Set `DATABASE_URL` / `S3_*` to switch to cloud Postgres or S3.
Pinned versions: `@electric-sql/pglite@0.6.1` + `@electric-sql/pglite-pgvector@0.1.1`, `@playwright/test@1.65.1`, `typescript@7.0.2`.

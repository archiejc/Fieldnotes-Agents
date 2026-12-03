# Milestone M5 Scope — `sidekick-orchestrator` SSE Router & Unified Express+Vite Server (`F22`–`F23`)

- **Sub-Orchestrator**: `sub_orch_m5_gen9` (`7d2f1562b7ebea7680910e626d5fe667`; successor to dead `sub_orch_m5_gen8`)
- **Root Parent Orchestrator (Direct Completion Recipient)**: `51d04331f8447b5d837ae782cd0c69d2`
- **SCOPE GUARD (from user/Sentinel, 2026-12-02T04:22Z)**: After Round 17, M5 PASSES if Auditor CLEAN + all repo tests pass in an independent verifier run + all functional/protocol checks (HTTP/REST/SSE/multipart/Range/security/concurrency/regressions) pass. Pure natural-language phrasing edge cases of the HEURISTIC FALLBACK intent classifier are NON-BLOCKING Known Limitations (LLM routing is primary). BLOCKING = functional/protocol/security/data-integrity/crash/ReDoS/regression/Curate-First violation that wrongly mutates data in a common, non-esoteric case.
- **Features**: `F22` (`sidekick-orchestrator` SSE Streaming Router & Skill Registry) + `F23` (Unified Express+Vite Server & REST/Multipart/Range/SSE API)

## Exclusive File Write Ownership (`[Owned: M5]`)
Workers in Milestone M5 may ONLY create or modify:
1. `server/skills/registry.ts`
2. `server/orchestrator/sidekickOrchestrator.ts`
3. `server/routes/projects.ts`
4. `server/routes/sources.ts`
5. `server/routes/models.ts`
6. `server/routes/ontologyAndGraph.ts`
7. `server/routes/artifacts.ts`
8. `server/routes/sidekick.ts`
9. `server/app.ts`
10. `server/index.ts`
11. `server/__tests__/m5_mock_fixtures.ts` & `server/__tests__/m5_server_orchestrator.test.ts` (append new regression subtests only — NEVER delete, weaken, or skip `Tests 1..22` or `src/domain/workspace.test.ts`)

## Strictly Forbidden Files & Opaque-Box Rule
- **NEVER MODIFY**: `package.json`, `package-lock.json`, `tsconfig.json`, `vite.config.ts`, `.npmrc`, `.gitignore`, `src/**` (including `src/domain/workspace.test.ts`), `server/db/**`, `server/storage/**`, `server/providers/**`, `server/parsers/**`, `server/skills/{types.ts,model-onboarding/**,multimodal-slicer/**,curation-scoper/**,ontology-architect/**,kg-extractor-resolver/**,epistemic-auditor/**,graph-curator/**,grounded-synthesizer/**,__tests__/**}`, `playwright.config.ts`, `tests/e2e/**`, `PROJECT.md`, `TEST_INFRA.md`, `TEST_READY.md`, `AGENTS.md`, `GEMINI.md`.
- **OPAQUE-BOX E2E GUARDRAIL**: M5 Explorers, Workers, Reviewers, Challengers, and Auditors MUST NEVER read, list, or inspect `tests/e2e/**`, `playwright.config.ts`, or `TEST_READY.md`! Only `/home/antigravity/archiejc/Fieldnotes-Agents/.agents/teamwork/ORIGINAL_REQUEST.md`, `/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/611e5739-186b-4581-ad8f-cc4c420f1d64/agent_backend_architecture.md`, `/home/antigravity/archiejc/Fieldnotes-Agents/PROJECT.md`, and `/home/antigravity/archiejc/Fieldnotes-Agents/TEST_INFRA.md` may be read as specification.
- **ZERO `/tmp` & ISOLATION RULE**: NEVER use `/tmp` or `/var/tmp`, NEVER touch `./.fieldnotes-data/`, repo `dist/`, or port `3000` (and do NOT run unisolated `vite build` which writes `dist/`). Every subagent MUST set `SCRATCH="/home/antigravity/.gemini/jetski/scratch/teamwork_tmp/<subagent-conversation-id>"`, `mkdir -p -m 700 "$SCRATCH"`, `export TMPDIR="$SCRATCH"`, bind `127.0.0.1:0`, use `memory://` or `"$SCRATCH/pgdata"` + `"$SCRATCH/blobs"`, and delete `"$SCRATCH"` (`rm -rf "$SCRATCH" && test ! -e "$SCRATCH"`) BEFORE writing `handoff.md`. Note: when running M1's `server/db/__tests__/foundation.test.ts`, always pass `Cwd: "$SCRATCH"` (`NODE_PATH="/home/antigravity/archiejc/Fieldnotes-Agents/node_modules"`) so `foundation.test.ts`'s `process.cwd()/.fieldnotes-data` stays inside `$SCRATCH`!

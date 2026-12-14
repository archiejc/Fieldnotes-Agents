---
trigger: always_on
description: Harness² always-on budget caps, 5-tier component ladder, domain experience priors, and reference-free guardrails.
---

# Harness² Architecture & Budget Discipline

1. **Five-Tier Component Economic Ladder**:
   - `Skill (on-demand) > Script (deterministic check) > Subagent > Hook > Always-on Text`.
   - Keep procedures in `SKILL.md` and domain priors in on-demand cards, never bloated always-on prose.

2. **Dual Always-On Character Caps (`增一删一`)**:
   - Codex hard cap `8,000` chars (always-on rules; Sidekick base system prompt); Antigravity hard cap `24,000` chars (combined always-on rules, prompt, tool catalog, and `INDEX.md`).
   - Enforce strict add-one-delete-one discipline via `npm run check:harness-budget`.

3. **Zero-Vector Domain Experience Store**:
   - Cold-start projects start clean with zero injected domain cards.
   - Match `.agents/experiences/INDEX.md` cues lexically, require non-empty `cue`, `lesson`, `evidence`, and positive attribution, and frame retrieved priors as hypotheses (`"there it was a fact, here it is a hypothesis"`).

4. **INV/DOM Separation & `KEEP_BASE` Guardrails**:
   - Decouple workflow invariants (`INV`) from domain rules (`DOM`), bound retries (`STAGE_ATTEMPTS <= 2`), reject empty/placeholder/dangling `[SLC-*]` outputs as `UNSAFE`, keep `KEEP_BASE` fallback, and require independent evidence for every retained edit.

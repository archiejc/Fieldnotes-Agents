---
trigger: always_on
description: Harness² budget caps, component ladder, experience priors, and KEEP_BASE guardrails.
---

# Harness² Architecture & Budget Discipline

1. **Component Ladder**: `Skill > Script > Subagent > Hook > Always-on Text`. Keep procedures in `SKILL.md` and domain priors in on-demand cards.
2. **Budget Caps (`增一删一`)**: Codex repo rules+index cap `8,000` (target `<= 6,800`); Sidekick runtime cap `24,000` (rules+prompt+tools+INDEX). Run `npm run check:harness-budget`.
3. **Zero-Vector Experience Store**: Cold-start injects 0 cards; match `INDEX.md` cues lexically with clean attribution + contrastive evidence, treated strictly as hypotheses.
4. **INV/DOM & `KEEP_BASE`**: Separate invariants from domain protocol, bound `STAGE_ATTEMPTS <= 2`, reject empty/dangling `[SLC-*]` as `UNSAFE`, keep `KEEP_BASE` fallback.

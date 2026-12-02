---
name: model-onboarding
description: "Conversational 4-slot model onboarding, subscription policy compliance guardrails, and endpoint connectivity diagnostics."
slot: none
stage: all
version: 1
triggers:
  - open_model_setup
  - configure_model
  - model_setup
  - switch_provider
---

# Skill 0 · `model-onboarding`

## Purpose
Guides the researcher through zero-clutter conversational configuration of the 4 task capability slots inside `AgentRail` (`SidekickModelSetupCard`) without adding any persistent top-bar settings chrome:
1. `multimodal_ingest` — Native multimodal parsing & slicing for PDF, audio, photo, and video field sources.
2. `fast_extract` — Rapid Stage 01 curation scoping, Stage 02 base KG mention/triple extraction, and Stage 03 natural-language governance.
3. `deep_reasoning` — Stage 02 comparative multi-lens ontology induction, Stage 03 cross-source tension/hypothesis auditing, and grounded deliverable synthesis.
4. `embedding` — Cross-provider L2-normalized `vector(768)` semantic indexing for `pgvector` HNSW cosine retrieval and entity co-reference resolution.

## Supported Provider Channels & Guardrails
- **`gemini_api` (Google AI Studio API Key)**: Official free-tier and pay-as-you-go Gemini API channel supporting all 4 slots (`gemini-2.5-flash`, `gemini-2.5-pro`, `gemini-embedding-001`).
- **`vertex_adc` (Google Cloud Vertex AI ADC / Service Account)**: Official enterprise IAM, `gcloud auth application-default login`, and Google Cloud Credits channel (including Cloud Credits bundled with Google One AI Ultra or developer programs) supporting all 4 slots.
- **`codex_cli` (Official Local OpenAI Codex CLI Session)**: Reuses an authenticated local `codex login` session (ChatGPT Plus/Pro or API key) via `codex exec --output-schema` strictly for text-only slots (`fast_extract` and `deep_reasoning`). **Hard Guardrail**: `codex_cli` MUST NEVER be bound to `multimodal_ingest` or `embedding`, and `~/.codex/auth.json` MUST NEVER be read directly.
- **`openai_compatible` (Custom OpenAI-Compatible Endpoint)**: Any custom `baseURL` + `apiKey` + model ID (OpenAI, OpenRouter, vLLM, Ollama, DeepSeek, etc.) with automatic 3-tier structured JSON output fallback.

## Mandatory Google Policy Compliance Warning (Clause 6)
Personal consumer Google One AI Pro / AI Ultra subscriptions migrated to closed Antigravity (`agy`) OAuth endpoints. Third-party extraction, proxying, or wrapping of personal consumer `agy` OAuth tokens violates Google Terms of Service (Clause 6) and triggers automated Google account suspension/bans. Always direct researchers to Google AI Studio API Keys (`gemini_api`), Vertex AI ADC (`vertex_adc`), or Google Cloud Credits instead.

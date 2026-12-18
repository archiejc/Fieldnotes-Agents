<p align="center">
  <img src="build-resources/icon.png" alt="FieldNotes" width="84" height="84" />
</p>

<h1 align="center">FieldNotes</h1>

<p align="center">
  <strong>Local-first multimodal qualitative research, multi-lens ontology, and citation-locked knowledge graph studio.</strong><br />
  Zero-setup Desktop apps for macOS &amp; Windows, zero-<code>tsx</code> MCP tooling for 6 coding agents, and an optional local PP-Structure document parser.
</p>

<p align="center">
  <a href="https://github.com/archiejc/Fieldnotes-Agents/releases/latest"><strong>Download Latest Release</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="https://drive.google.com/file/d/1FiKEGRZpFMgwEWZR9BB9Unr7FtyEFVhH/view?usp=sharing"><strong>Watch Walkthrough Video (02:28 · 1080p60)</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="#2-connect-coding-agents-via-mcp--skills"><strong>MCP &amp; Agent Setup</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="./LICENSE"><strong>Apache-2.0</strong></a>
</p>

---

## Walkthrough Demo

[![Watch the FieldNotes end-to-end research walkthrough on Google Drive (02:28, 1080p60)](docs/assets/demo-video-poster.jpg)](https://drive.google.com/file/d/1FiKEGRZpFMgwEWZR9BB9Unr7FtyEFVhH/view?usp=sharing)

> **[Watch the full 1080p60 demo video on Google Drive (02:28) &rarr;](https://drive.google.com/file/d/1FiKEGRZpFMgwEWZR9BB9Unr7FtyEFVhH/view?usp=sharing)**
>
> End-to-end urban renewal research walkthrough across all four stages:
> **01 Data Curation** (ingesting PDFs, plans, and field surveys into page-anchored atomic excerpts) &rarr; **02 Multi-Lens Ontology** (structuring domain entities and relations) &rarr; **03 Knowledge Graph** (auditing cross-document evidence and missing records across graph hops) &rarr; **04 Grounded Synthesis** (generating an illustrated research report with click-through traceability back to original maps and source pages).

---

## Why FieldNotes?

FieldNotes is built for researchers, analysts, and agentic workflows that require **every claim to stay anchored to primary sources** — without uploading sensitive corpora to a hosted SaaS or locking into a single model vendor.

| Capability | What Makes It Different |
| :--- | :--- |
| **4-Stage Grounded Thread** | **01 Curate** (atomic sourced slices) &rarr; **02 Ontology** (multi-lens entity &amp; relation schemas) &rarr; **03 Graph** (citation-locked knowledge graphs) &rarr; **04 Synthesis** (traceable deliverables linked back to exact PDF pages and figures). |
| **Zero-API-Key Agent Routing** | Auto-detects locally signed-in coding assistants (**Claude Code**, **OpenAI Codex CLI**, **Google Antigravity (`agy`)**, **Cindy**, **Cursor**, **DeepSeek Harness**) as well as local OpenAI-compatible runtimes (**Ollama**, **LM Studio**) — or connect Gemini / OpenAI-compatible API keys anytime. |
| **Local-First &amp; Single-Instance Safe** | Bundles the full studio UI and embedded `PGlite` + `pgvector` database on `127.0.0.1`. Desktop, standalone CLI (`fieldnotes`), and MCP server (`fieldnotes-mcp`) share one local data directory coordinated via `startup.lock` + `instance.json` with real-time SSE sync. |
| **Prebuilt Zero-`tsx` MCP &amp; Skills** | One-line stdio JSON-RPC 2.0 MCP server (`fieldnotes-mcp`) paired with a single-source `skills/fieldnotes/SKILL.md` so external agents drive curation, ontology modeling, and graph synthesis directly on your live workspace. |
| **Multimodal &amp; Layout-Aware Parsing** | Native multimodal document ingestion plus an optional local **PP-Structure v3** OCR, table, and formula parser microservice (`services/pp-structure`) for dense academic PDFs and scanned records. |
| **Desktop Polish &amp; Portable Backups** | Native macOS (Apple Silicon &amp; Intel) and Windows installers, Light / Dark / System themes, a preloaded `Case #04` urban courtyard sample project for instant exploration, and optional Desktop OAuth 2.0 PKCE Google Drive project backup &amp; restore (zero Firebase dependency). |

---

## 1. Desktop App Download (Recommended)

Download the latest release installer for your platform from **[GitHub Releases](https://github.com/archiejc/Fieldnotes-Agents/releases/latest)**:

- **macOS (Apple Silicon `arm64`):** `FieldNotes-<version>-mac-arm64.dmg`
- **macOS (Intel `x64`):** `FieldNotes-<version>-mac-x64.dmg`
- **Windows (`x64`):** `FieldNotes-<version>-win-x64.exe`
- Verify checksums against `SHA256SUMS.txt`.

No Node.js, Python, or terminal setup is required. FieldNotes Desktop bundles the web studio, embedded `PGlite` + `pgvector` storage, and automatic single-instance coordination on `127.0.0.1`.

### Shared OS User Data Directory

Desktop, standalone CLI (`fieldnotes`), and MCP server (`fieldnotes-mcp`) automatically share the same local data directory so two processes never double-open or corrupt `PGlite`:

| Platform | Default Data Directory |
| :--- | :--- |
| macOS | `~/Library/Application Support/FieldNotes` |
| Windows | `%APPDATA%\FieldNotes` |
| Linux | `~/.local/share/fieldnotes` (`$XDG_DATA_HOME/fieldnotes`) |

Override anytime with `FIELDNOTES_DATA_DIR=/path/to/data`.

### First-Launch Notes (Unsigned Builds)

Official tagged macOS releases built with Apple Developer ID credentials are signed and notarized. When opening an unsigned local or preview build for the first time:

- **macOS (Gatekeeper):** Open **System Settings &rarr; Privacy &amp; Security &rarr; Open Anyway**, or after dragging `FieldNotes.app` into `/Applications` run:
  ```bash
  xattr -cr /Applications/FieldNotes.app
  ```
- **Windows (SmartScreen):** In the **Windows protected your PC** dialog, click **More info &rarr; Run anyway**.

### Quick Onboarding (Zero CLI Required)

Launch FieldNotes Desktop to immediately explore the preloaded `Case #04` urban courtyard research project, or connect a model in three ways from the setup panel:

1. **Local Coding Assistant** — Auto-detect and use your signed-in **Claude Code**, **OpenAI Codex CLI**, **Google Antigravity (`agy`)**, **Cindy**, **Cursor**, or **DeepSeek Harness** with no commercial API key.
2. **Local Model Service** — Connect **Ollama** (`http://127.0.0.1:11434/v1`) or **LM Studio** (`http://127.0.0.1:1234/v1`) with zero API keys.
3. **Model API Key** — Enter a Google Gemini or OpenAI-compatible API key.

---

## 2. Connect Coding Agents via MCP &amp; Skills

External agent sessions supply all reasoning (`01 Curate` &rarr; `02 Ontology` &rarr; `03 Graph` &rarr; `04 Synthesis`) while FieldNotes persists workspaces locally and broadcasts live updates to the Desktop or browser studio via SSE. No LLM API key is needed inside FieldNotes in MCP mode.

### Paste GitHub URL to Your Agent

Give your coding agent this repository URL and prompt:

```text
Install FieldNotes MCP (npx -y -p github:archiejc/Fieldnotes-Agents fieldnotes-mcp) and follow https://github.com/archiejc/Fieldnotes-Agents/blob/main/skills/fieldnotes/SKILL.md
```

### One-Line Prebuilt Zero-`tsx` MCP Commands

- **Direct from GitHub:**
  ```bash
  npx -y -p github:archiejc/Fieldnotes-Agents fieldnotes-mcp
  ```
- **From npm registry (once published as `fieldnotes`):**
  ```bash
  npx -y fieldnotes mcp   # Stdio JSON-RPC 2.0 MCP server (Content-Length & NDJSON framing)
  npx -y fieldnotes       # Standalone local studio server on 127.0.0.1
  ```

### Supported Agent Hosts (`skills/fieldnotes/SKILL.md`)

- **Claude Code** (`~/.claude.json` + `~/.claude/skills/fieldnotes/SKILL.md`; or `--project-dir <dir>` for project `.mcp.json`)
- **OpenAI Codex CLI** (`~/.codex/config.toml` + `~/.codex/skills/fieldnotes/SKILL.md`)
- **Cindy** (`~/.cindy/mcp.json` + `~/.cindy/skills/fieldnotes/SKILL.md`)
- **Cursor** (`~/.cursor/mcp.json` + `~/.cursor/skills/fieldnotes/SKILL.md`)
- **Google Antigravity (`agy`)** (`~/.gemini/antigravity/mcp_config.json` + `~/.gemini/antigravity/skills/fieldnotes/SKILL.md`)
- **DeepSeek Harness** (`~/.deepseek/mcp_servers.json` + `~/.deepseek/skills/fieldnotes/SKILL.md`)

From a source checkout, install configs and `SKILL.md` across hosts with:

```bash
npm run plugin:install -- --host=all   # or codex|antigravity|claude_code|cindy|cursor|deepseek_harness
```

---

## 3. Source Development &amp; Optional Integrations

### Source Quickstart

```bash
npm install
npm run dev
```

The local development server binds strictly to `127.0.0.1:3000`.

### Optional Local PDF / Table / Formula Parser (PP-Structure v3)

For local offline OCR and table/formula extraction (`services/pp-structure`), start the Docker microservice:

```bash
npm run parser:up      # CPU mode on http://127.0.0.1:8080
npm run parser:up:gpu  # Optional GPU compose
```

### Optional Google Drive Sync (Desktop Loopback PKCE OAuth 2.0)

Google Drive export/import and project backup restore use standard OAuth 2.0 PKCE over an ephemeral `127.0.0.1` loopback callback server — no Firebase dependency is used.

- **Configuration precedence:** `FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID` / `FIELDNOTES_GOOGLE_OAUTH_CLIENT_SECRET` (or `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET`) environment variables (see `.env.example`) &rarr; bundled release client defines &rarr; local `client_secret_*.json` (or Client ID) imported in the Google Drive modal (`google-drive-oauth-client.json`, `0o600`).
- **Sign out vs Clear local client config:** **Sign out** revokes and deletes encrypted user OAuth tokens (`google-drive-credentials.enc.json`) while keeping your OAuth client configuration; **Clear local client config** removes the saved local `google-drive-oauth-client.json` file (and cancels any in-progress sign-in attempt).
- **Standalone source / npm builds without repo secrets:** Builds cleanly with `configured: false` and degrades gracefully until an environment variable is set or a `client_secret_*.json` file is imported in the UI.

### Verification &amp; Build Commands

```bash
npm run check:harness-budget
npm run lint
npm test
pytest -o cache_dir=/tmp/pytest_cache services/pp-structure
npm run build
```

---

## License

Licensed under the **Apache License, Version 2.0**. See [LICENSE](./LICENSE).

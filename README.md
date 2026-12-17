# FieldNotes (`fieldnotes`)

**Local-first multimodal qualitative research, multi-lens ontology, and grounded knowledge graph studio — with zero-setup Desktop apps (`macOS` + `Windows`), zero-`tsx` MCP tooling for 6 coding agents, and an optional local PP-Structure document parser.**

> Three stages, one verifiable thread: **01 Curate** (atomic sourced slices) -> **02 Ontology** (multi-lens entity & relation schemas) -> **03 Graph** (citation-locked knowledge graphs & grounded deliverables).

---

## 1. Desktop App Download (Recommended for Non-CLI & GUI Workflows)

Download the latest release installer for your platform from **GitHub Releases**:

- **macOS (Apple Silicon `arm64`):** `FieldNotes-<version>-mac-arm64.dmg`
- **macOS (Intel `x64`):** `FieldNotes-<version>-mac-x64.dmg`
- **Windows (`x64`):** `FieldNotes-<version>-win-x64.exe`
- Verify checksums against `SHA256SUMS.txt`.

No Node.js, Python, or terminal configuration is required. FieldNotes Desktop bundles the web studio, embedded `PGlite` + `pgvector` storage, and automatic instance coordination on `127.0.0.1`.

### Shared OS User Data Directory
Desktop, standalone CLI (`fieldnotes`), and MCP server (`fieldnotes-mcp`) share the exact same data location automatically (with `startup.lock` + `instance.json` single-instance coordination so two processes never corrupt or double-open `PGlite`):

| Platform | Default Data Directory |
| :--- | :--- |
| macOS | `~/Library/Application Support/FieldNotes` |
| Windows | `%APPDATA%\FieldNotes` |
| Linux | `~/.local/share/fieldnotes` (`$XDG_DATA_HOME/fieldnotes`) |

Override anytime with `FIELDNOTES_DATA_DIR=/path/to/data`.

### First-Launch Notes (Unsigned Release Builds)
When opening an unsigned GitHub Release build for the first time:

- **macOS (Gatekeeper):** If macOS says the app cannot be opened from an unidentified developer, open **System Settings -> Privacy & Security -> Open Anyway**, or after dragging `FieldNotes.app` into `/Applications` run:
  ```bash
  xattr -cr /Applications/FieldNotes.app
  ```
- **Windows (SmartScreen):** In the **Windows protected your PC** dialog, click **More info** -> **Run anyway**.

### Beginner Onboarding (Zero CLI Installed)
Launch FieldNotes Desktop to immediately explore the preloaded `Case #04` urban courtyard research project, or connect any model in three paths from the setup modal:
1. **Local Model Service** — Connect Ollama (`http://127.0.0.1:11434/v1`) or LM Studio (`http://127.0.0.1:1234/v1`) with zero API keys.
2. **Model API Key** — Enter a Google Gemini or OpenAI-compatible API key.
3. **Local Coding Assistant** — Sign in with **Claude Code**, **OpenAI Codex CLI**, **Cindy**, **Cursor**, **Google Antigravity (`agy`)**, or **DeepSeek Harness**.

---

## 2. Paste GitHub URL or One-Line MCP & Skill Install

External agent sessions supply all reasoning (`01 Curate` -> `02 Ontology` -> `03 Graph`) while FieldNotes persists workspaces locally and broadcasts live updates to the Desktop or browser studio via SSE. No LLM API key is needed inside FieldNotes in MCP mode.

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

### Supported Hosts (Single-Source-of-Truth `skills/fieldnotes/SKILL.md`)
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

## 3. Source Development & Optional PP-Structure Docker Setup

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
- **Configuration precedence:** `FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID` / `FIELDNOTES_GOOGLE_OAUTH_CLIENT_SECRET` (or `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET`) environment variables (see `.env.example`) -> bundled release client defines -> local `client_secret_*.json` (or Client ID) imported in the Google Drive modal (`google-drive-oauth-client.json`, `0o600`).
- **Sign out vs Clear local client config:** **Sign out** revokes and deletes encrypted user OAuth tokens (`google-drive-credentials.enc.json`) while keeping your OAuth client configuration; **Clear local client config** removes the saved local `google-drive-oauth-client.json` file (and cancels any in-progress sign-in attempt).
- **Standalone npm / source builds without repo secrets:** When built without `GOOGLE_OAUTH_CLIENT_ID` / `FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID` secrets, standalone builds and `npm pack` tarballs succeed cleanly with `configured: false` and degrade gracefully until a user sets the environment variable or imports a `client_secret_*.json` file in the UI.

### Verification & Desktop Packaging Commands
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

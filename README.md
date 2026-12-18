# MUSE Memory Hub (`muse-memory-hub`)

**English** | [简体中文](./README.zh-CN.md)

MUSE indexes local coding sessions from Claude Code, Codex, Gemini and ZCode. It lets an agent look up decisions within a project and resume a Gemini/Antigravity session from a filtered Markdown file.

**Try `npm run demo`** with synthetic data. The screenshot shows the optional Olympus interface. This repository supplies the memory service, command-line tools and hooks.

![MUSE Memory Urn & Bilingual Marginalia View (when paired with Olympus Sanctum UI)](./docs/screenshots/muse-sanctum-urn.png)

---

## 1. What the demo checks

1. **Private context.** A coding turn excludes private notes even after a personal turn. Four logical scopes share a SQLite database. Window access and agent permissions use separate records.
2. **Project boundaries.** Two repositories have the same `auth` module. The router selects rules by directory, including a check for similarly named sibling folders.
3. **Session handoff.** The compiler reads JSONL in 64 KiB chunks, filters tool output and redacts recognized secrets. It hashes the exported user text. The demo checks two messages, including a trailing tab and a masked sample token.
4. **Transcript reads.** The Gemini/Antigravity `PreToolUse` hook checks `read_file` and `view_file` for recognized transcript paths. It rejects unbounded reads and spans over 45 lines. A separate watcher checks for pending work before an automatic handoff.

In the [synthetic fixture](./examples/synthetic-sessions/long-debug-session.gemini.jsonl), the demo repeats diagnostic lines to produce **275.0 KiB of JSONL**. The exported Markdown was **3.4 KiB** in one run, a **98.8% byte reduction** excluding sidecar files. The separate 99.7% estimate compares a preset peak of 248,000 tokens with roughly 831 tokens estimated from the output character count. No model usage or billing data was collected.

---

## 2. System Architecture

```mermaid
flowchart TB
  subgraph Clients["Multi-Agent Clients (4 Platforms)"]
    CC["Claude Code<br/>(MCP + Skill + JSONL)"]
    CX["OpenAI Codex<br/>(UserPromptSubmit Hook + MCP)"]
    GM["Gemini / Antigravity<br/>(PreInvocation / PreToolUse / Stop Hooks + MCP)"]
    ZC["ZCode<br/>(Read-Only SQLite + Memory Sync)"]
  end

  subgraph Guardrails["Runtime Context & Lifecycle Guardrails"]
    LH["Lifecycle hook<br/>Deduplicate IDs and project instructions"]
    CG["Gemini transcript guard<br/>Bounded reads of up to 45 lines"]
    QG["Handoff watcher<br/>Check pending tasks and subagents"]
  end

  subgraph Core["MUSE Core Engine (0 npm Dependencies · Node.js)"]
    MCP["JSON-RPC 2.0 Stdio MCP Server<br/>(5 Strictly Whitelisted Tools)"]
    HTTP["Optional Local REST Server<br/>(--max-old-space-size=48 · Per-Window SHA-256 Capability Tokens)"]
    RC["Deterministic Scope Router & Secret Redactor<br/>(12 Credential Patterns + Per-Turn Vault Intersection)"]
    RE["Streaming relay compiler<br/>UTF-8 decoding and SHA-256 of redacted text"]
  end

  subgraph Storage["Local Sovereign Storage (0600 Permissions)"]
    DB[("SQLite WAL + Trigram FTS5<br/>• global_base<br/>• work_research (proj:/path isolated)<br/>• personal_inner (Monotonic privacy_lock=1)<br/>• raw_archive (Atomic FTS5 Triggers)")]
    RL["Markdown handoffs & Sidecars<br/>data/relays/<uuid>.md (.tmp + fsync + .prev)"]
  end

  CC & CX & GM & ZC --> MCP
  CX & GM --> LH
  GM --> CG & QG
  LH --> RC
  CG & QG --> RE
  MCP & HTTP --> RC & RE
  RC --> DB
  RE --> DB & RL
```

---

## 3. Run the demo and standalone checks

Tested on macOS arm64 with **Node.js 26.4.0**. The engine range reflects the availability of [SQLite](https://nodejs.org/api/sqlite.html) and [Zstandard](https://nodejs.org/api/zlib.html) in Node. Other releases and operating systems have not been verified here. These commands require no npm packages or API keys.

```bash
git clone https://github.com/DuRuimig/muse-memory-hub.git
cd muse-memory-hub

# Run four synthetic scenarios
npm run demo

# Run the standalone regression suite
npm test
```

The demo uses temporary files. The standalone run passed 5 suites with 304 assertion calls, including repeated checks in loops. The file descriptor check reported `leakedFds = 0`. Leave `OLYMPUS_ROOT` unset for this mode.

**Optional integration.** Pointing `OLYMPUS_ROOT` at Olympus with Playwright and Chromium enables additional browser checks. The test may also sample an existing macOS daemon. In one combined run the daemon and test bus averaged 64.51 MiB over 10 seconds, above the 55 MiB test threshold. That run failed. The [engineering notes](./docs/ARCHITECTURE_AND_AUDIT_CASES.md) describe the measurement boundaries.

---

## 4. MCP Client & Hook Integration

The [MCP server](./src/mcp-server.mjs) exposes five tools over standard input and output.

| MCP Tool | Purpose & Security Contract |
| :--- | :--- |
| `memory_auto_route` | Routes memories by `(intent, topic, cwd, session_id)`. Filters out `personal_inner` on `work_code_research` / `general_chat` or when `session_id` is omitted; enforces exact directory-prefix isolation for `proj:/abs/path` rules. |
| `memory_search_history` | Searches unified 4-client archive via SQLite `trigram` FTS5 (`>= 3` chars) with parameterized `LIKE` fallback (`1–2` chars). `includePersonalInner: true` cannot escalate privileges unless `session_id` holds an active `personal_inner` grant. |
| `memory_capture_signal` | Scrubs 12 secret/token formats (`redactSecrets`), caps payload to `<= 2,400` chars, computes project-scoped SHA-1 ID (`cap:*`), and performs monotonic-lock-preserving UPSERT. |
| `memory_refresh_archive` | Incrementally ingests local Codex (`.jsonl` + `.jsonl.zst` with `32 MiB` bomb ceiling), Claude Code, Gemini, ZCode, and optional `MUSE_OBSIDIAN_DIRS` notes outside SQLite write transactions, returning public-only counts. |
| `memory_get_handoff` | Verifies canonical UUID and 64-generation ancestor privacy chain (Fail-Closed `NOT_FOUND` if any ancestor is private), compiles or locates `data/relays/<uuid>.md`, and returns SHA-256 metadata + file path (`includeMarkdown: false` by default). |

### A. Claude Code (`~/.claude.json` or `.mcp.json`)

```json
{
  "mcpServers": {
    "ai-memory-hub": {
      "command": "node",
      "args": ["--no-warnings", "/ABSOLUTE/PATH/TO/muse-memory-hub/src/mcp-server.mjs"]
    }
  }
}
```

### B. OpenAI Codex (`~/.codex/config.toml` & `~/.codex/hooks.json`)

```toml
# ~/.codex/config.toml
[mcp_servers.ai-memory-hub]
command = "node"
args = ["--no-warnings", "/ABSOLUTE/PATH/TO/muse-memory-hub/src/mcp-server.mjs"]
```

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node --no-warnings /ABSOLUTE/PATH/TO/muse-memory-hub/src/lifecycle-hook.mjs"
          }
        ]
      }
    ]
  }
}
```

### C. Gemini CLI / Antigravity (`~/.gemini/config/mcp_config.json` & `hooks.json`)

```json
{
  "mcpServers": {
    "ai-memory-hub": {
      "command": "node",
      "args": ["--no-warnings", "/ABSOLUTE/PATH/TO/muse-memory-hub/src/mcp-server.mjs"]
    }
  }
}
```

> Inspect the local adapter configuration before changing it.
> ```bash
> node --no-warnings src/adapter-sync.mjs inspect
> ```

### D. Optional Local Customization (`config/`)

To add Markdown folders, project aliases or custom seed cards, review the local data sources before running ingestion.
1. Copy [`config/muse.config.example.json`](./config/muse.config.example.json) to `config/muse.config.local.json` (gitignored) or set `MUSE_OBSIDIAN_DIRS`.
2. Copy [`config/seeds.example.json`](./config/seeds.example.json) to `config/seeds.local.json` (gitignored) and run `npm run ingest`.

---

## 5. Key Engineering Design Choices & Trade-Offs

| Decision | Chosen Mechanism | Why This Trade-Off? |
| :--- | :--- | :--- |
| Handoff | Stream JSONL and hash redacted text | Preserves checked formatting without a model call. Excluded content cannot be recovered from the Markdown. |
| Retrieval | SQLite FTS5 with directory filters | Runs locally. Search quality depends on matching terms and correct project metadata. |
| Access | `ui_window_tokens` and `session_scopes` | An unlocked window does not grant the same access to a coding session. |
| Dependencies | Built-in Node modules | No npm install for standalone use. The runtime version matters, and the optional browser tests need extra tools. |

---

## 6. Known Limitations & Roadmap

1. **Lexical Trigram FTS5 vs. Dense Semantic Recall**:
   Search uses trigrams and keyword weights. A query for “authentication” may miss a note that only mentions “sign-in”.
2. **Single-User Local Host Threat Model**:
   Treat the database and exported files as private. Processes under the same user account can read files that the account can access. Pattern matching may miss personal data or unfamiliar credentials. Review exports before sharing.
3. **IDE Transcript Schema Coupling**:
   Native relay compilation and transcript guards currently target Gemini/Antigravity logs. Other clients support ingestion or MCP access, with hooks varying by client. Changes to log formats may affect extraction.

See [four engineering case studies](./docs/ARCHITECTURE_AND_AUDIT_CASES.md) for examples and regression coverage.

---

## 7. Repository Layout

```text
muse-memory-hub/
├── config/
│   ├── muse.config.example.json    # Optional Obsidian dirs & project alias template
│   └── seeds.example.json          # Optional custom seed memory cards template
├── docs/
│   └── ARCHITECTURE_AND_AUDIT_CASES.md
├── examples/
│   └── synthetic-sessions/         # Synthetic multi-client JSONL fixtures for demo
├── scripts/
│   └── demo-walkthrough.mjs        # 4-scene sandbox showcase (`npm run demo`)
├── skills/
│   └── ai-memory-router/SKILL.md   # Agent routing skill definition
├── src/
│   ├── adapter-sync.mjs            # Atomic 4-client config & TOML-validated hook sync
│   ├── auth-policy.mjs             # Monotonic privacy lock & SHA-256 window capability tokens
│   ├── auto-relay-watcher.mjs      # Detached post-turn quiescent lease worker
│   ├── cli.mjs                     # Direct CLI (`route | search | capture | review | ingest`)
│   ├── context-guard-hook.mjs      # Fail-Closed PreToolUse >45-line transcript guard
│   ├── db.mjs                      # SQLite WAL schema, FTS5 triggers & 12-rule secret redactor
│   ├── http-server.mjs             # Local REST server with a 48 MiB old-space limit (/api/muse/*)
│   ├── ingestor.mjs                # Streaming 4-client + Zstd + Markdown ingestor
│   ├── lifecycle-hook.mjs          # Unified Gemini & Codex incremental injection hook
│   ├── mcp-server.mjs              # JSON-RPC 2.0 Stdio MCP server (5 whitelisted tools)
│   ├── muse-catalog.mjs            # Catalog aggregator, lineage folding & 4-wing classifier
│   ├── muse-config.mjs             # Fail-safe local config & env loader
│   ├── refine-zh.mjs               # Non-destructive importer cleanup & optional local seeds
│   ├── relay-engine.mjs            # 64 KiB UTF-8 relay compiler & 4+1 spawn gates
│   └── router-core.mjs             # Per-turn vault intersection & path-boundary isolation
├── tests/
│   └── verify-rc2-seal.mjs         # Standalone suites and optional Olympus checks
├── .env.example
├── .gitignore
├── LICENSE                         # MIT License
├── package.json                    # 0 dependencies / 0 devDependencies
├── README.md
└── README.zh-CN.md
```

---

## 8. License

AI coding tools assisted development. Released under the [MIT License](./LICENSE). Copyright (c) 2026 Ruiming Du (DuRuimig).

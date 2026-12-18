# MUSE Memory Hub (`muse-memory-hub`)

**English** | [简体中文](./README.zh-CN.md)

> **Zero-dependency, four-vault physically isolated AI Agent memory bus & deterministic 100% verbatim lossless session relay engine.**
> Built natively on Node.js 22+ (`node:sqlite` WAL + Trigram FTS5, `node:zlib` Zstandard, JSON-RPC 2.0 Stdio MCP) with **`0` third-party npm packages**, **`< 26 MiB` silent resident footprint**, and **300+ deterministic sandbox assertions**.

![MUSE Memory Urn & Bilingual Marginalia View (when paired with Olympus Sanctum UI)](./docs/screenshots/muse-sanctum-urn.png)

---

## 1. Why MUSE? (Real Context-Engineering Pain Points Solved)

Developers who work across multiple AI Coding Agents (**Claude Code**, **OpenAI Codex**, **Gemini / Antigravity**, **ZCode**) hit four structural failures in long-horizon engineering and research workflows:

1. **Black-Box LLM Compaction Hallucinates Constraints**:
   Standard `/compact` or LLM-generated conversation summaries silently drop exact mathematical notations, CLI flags, edge-case invariants, and negative constraints ("do *not* modify module X"), or conflate intermediate failed debugging drafts with the final working code.
   - **MUSE's Approach**: **Zero-LLM Deterministic Streaming Purification (`compileLosslessRelay`)**. MUSE streams multi-megabyte IDE JSONL logs in `64 KiB` stateful UTF-8 chunks, physically strips `95%+` of intermediate tool dumps and failed retries, and seals **100% of every user prompt byte-for-byte** (preserving indentation, CJK, Emojis, and trailing tabs) inside `<!-- MUSE_VERBATIM_USER turn=N bytes=B sha256=... -->` cryptographic anchors alongside each turn's final settled conclusion and live on-disk truth file index.

2. **Cross-Domain & Personal Privacy Bleed**:
   A single flat memory store inevitably leaks private personal reflections or relationship notes into coding sessions—or leaks confidential project state across unrelated repositories.
   - **MUSE's Approach**: **Four-Vault Physical Isolation + Monotonic Privacy Lock (`0 -> 1`)**. Memories are partitioned into `global_base`, `work_research`, `personal_inner` (`SANCTUARY`), and `raw_archive`. Coding and general turns physically exclude `personal_inner` at the SQL layer, enforce **zero count side-channels** (`lockedCount: null`), return byte-identical `404 NOT_FOUND` responses for locked vs. non-existent IDs, and immediately strip `personal_inner` on the very next coding turn (`C01` per-turn intersection).

3. **Same-Name Module Cross-Project Contamination (`proj-alpha/auth` vs. `proj-beta/auth`)**:
   Vector-similarity retrieval frequently confuses identically named modules (`auth`, `train`, `config`) across different repositories, injecting Project A's test runner or auth conventions into Project B.
   - **MUSE's Approach**: **Path-Boundary Scope Isolation & Scoped SHA-1 Capture IDs**. `passesProjectScopeIsolation` normalizes `cwd` via `path.resolve` with strict directory boundary checks (`/workspace/training-notes` never false-matches `proj:/workspace/train`), blocks 23 generic folder names (`src`, `app`, `train`, `test`, `docs`) from fuzzy keyword wakeups, and hashes `vault + normScope + cleanTitle` so identically titled rules in two repositories never collide or cross-pollinate.

4. **Context Window Self-Destruction & Premature Async Handoffs**:
   When a new session tries to inspect a previous session's raw `transcript_full.jsonl` via `read_file`, a single tool call can dump `200,000+` tokens of raw logs into context. Conversely, auto-handoff hooks that trigger immediately when a main agent enters `IDLE` while waiting on background tasks or subagents prematurely seal the session and lose the final wakeup turn.
   - **MUSE's Approach**: **Dual Runtime Guardrails** — a **Fail-Closed `PreToolUse` Guard** (`> 45` line reads on `transcript*` are denied and redirected to the `~1–3 KiB` lossless relay `.md` scroll) paired with a **`< 2 ms` True Quiescent Idle Guard** that inspects in-flight background tasks, `SUBAGENT_STATE_ALIVE` children, and `undelivered/` high-priority wakeups before sealing a `>= 90%` watermarked session.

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
    LH["Unified Lifecycle Hook<br/>(Incremental 0-Duplicate Injection + AGENTS.md Dedup)"]
    CG["PreToolUse Explosion Guard<br/>(Fail-Closed >45 Lines on transcript*.jsonl)"]
    QG["True Quiescent Idle Guard & Auto-Relay Watcher<br/>(<2ms Async Task/Subagent Probe + 4+1 Spawn Gates)"]
  end

  subgraph Core["MUSE Core Engine (0 npm Dependencies · Node.js 22+)"]
    MCP["JSON-RPC 2.0 Stdio MCP Server<br/>(5 Strictly Whitelisted Tools)"]
    HTTP["Optional Local REST Server<br/>(--max-old-space-size=48 · Per-Window SHA-256 Capability Tokens)"]
    RC["Deterministic Scope Router & Secret Redactor<br/>(12 Credential Patterns + Per-Turn Vault Intersection)"]
    RE["Streaming Lossless Relay Compiler<br/>(64KiB StringDecoder UTF-8 + Verbatim SHA-256 Anchors + Lineage Folding)"]
  end

  subgraph Storage["Local Sovereign Storage (0600 Permissions)"]
    DB[("SQLite WAL + Trigram FTS5<br/>• global_base<br/>• work_research (proj:/path isolated)<br/>• personal_inner (Monotonic privacy_lock=1)<br/>• raw_archive (Atomic FTS5 Triggers)")]
    RL["Immutable Relay Scrolls & Sidecars<br/>data/relays/<uuid>.md (.tmp + fsync + .prev)"]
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

## 3. Quick Start (30 Seconds · Zero `npm install`)

**Prerequisites**: macOS or Linux with **Node.js `>= 22.5.0`** (uses built-in `node:sqlite` and `node:zlib` Zstandard). No `npm install`, no external database daemon, and no API keys required.

```bash
git clone https://github.com/DuRuimig/muse-memory-hub.git
cd muse-memory-hub

# 1. Run the 4-scene interactive sandbox walkthrough (~170 ms in os.tmpdir())
npm run demo

# 2. Run the full 5-suite / 304-assertion RC2 final-seal verification harness (~20 s in os.tmpdir())
npm test
```

> **Zero Host Mutation Guarantee**: Both `npm run demo` and `npm test` execute strictly inside ephemeral `os.tmpdir()` directories and ephemeral localhost ports (`127.0.0.1:0`), verifying `0` writes to `./data/` or `~/Desktop` before exiting.

---

## 4. MCP Client & Hook Integration

MUSE exposes a lightweight (`~10.7 MiB` RSS) JSON-RPC 2.0 Stdio MCP Server at [`src/mcp-server.mjs`](./src/mcp-server.mjs) with 5 strictly whitelisted tools:

| MCP Tool | Purpose & Security Contract |
| :--- | :--- |
| `memory_auto_route` | Routes memories by `(intent, topic, cwd, session_id)`. Physically blocks `personal_inner` on `work_code_research` / `general_chat` or when `session_id` is omitted; enforces exact directory-prefix isolation for `proj:/abs/path` rules. |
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

> **Non-Destructive Auto-Sync CLI**: You can inspect or atomically sync local client configurations (with automatic 3-generation `.bak` rotation and strict JSON/TOML syntax validation that aborts rather than overwriting malformed user files) via:
> ```bash
> node --no-warnings src/adapter-sync.mjs inspect
> ```

### D. Optional Local Customization (`config/`)

Public clones contain zero hardcoded personal paths or seeds. To add your own Markdown/Obsidian folders, project aliases, or seed memory cards:
1. Copy [`config/muse.config.example.json`](./config/muse.config.example.json) to `config/muse.config.local.json` (gitignored) or set `MUSE_OBSIDIAN_DIRS`.
2. Copy [`config/seeds.example.json`](./config/seeds.example.json) to `config/seeds.local.json` (gitignored) and run `npm run ingest`.

---

## 5. Key Engineering Design Choices & Trade-Offs

| Decision | Chosen Mechanism | Why This Trade-Off? |
| :--- | :--- | :--- |
| **Session Compression** | Deterministic Streaming Extraction + Per-Turn SHA-256 Verbatim Anchors | Eliminates LLM summarization latency, API cost, and constraint-dropping hallucinations. Strips `95%–99%` tool noise while guaranteeing `100%` user-prompt fidelity. |
| **Hot-Path Retrieval** | SQLite WAL + `FTS5(tokenize='trigram')` + Deterministic Path/Scope Filters | Runs in `< 2 ms` inside a `< 48 MiB` V8 heap with `0` external binaries or embedding API calls. Native CJK + English arbitrary substring matching with zero tokenizer dictionary overhead, paired with database-level `AFTER INSERT/UPDATE/DELETE` triggers for `0` orphan FTS rows. |
| **UI vs. Agent Auth** | Split Tables: `ui_window_tokens` (SHA-256 capability token) vs. `session_scopes` | Prevents a desktop UI unlock of `SANCTUARY` from ever leaking private memories into a concurrently running coding agent session (`C01` isolation). |
| **Dependency Policy** | `0` npm packages (Pure Node.js 22 Standard Library) | Zero supply-chain attack surface, instant `git clone` reproducibility across years, and predictable memory behavior under `--max-old-space-size=48`. |

---

## 6. Known Limitations & Roadmap

We document architectural boundaries explicitly rather than overselling capabilities:

1. **Lexical Trigram FTS5 vs. Dense Semantic Recall**:
   The hot path deliberately uses deterministic `trigram` FTS5 + keyword/scope scoring instead of dense vector embeddings to guarantee `< 2 ms` latency, zero model download (`0 MB` ONNX/GGUF weights), and zero cross-project semantic hallucination. Synonym queries without lexical overlap (e.g., querying `"authentication"` when a historical note only wrote `"sign-in handshake"`) will not match unless bridged by domain tags. *Roadmap*: optional offline hybrid reranker (`sqlite-vec` cold-archive plugin) restricted strictly within already-authorized `(vault, project_scope)` partitions.
2. **Single-User Local Host Threat Model**:
   SQLite files (`0600`) and per-window capability tokens protect against accidental cross-session AI context bleed, unauthorized localhost browser tab CSRF/Origin probing, and count side-channels. They are **not** designed to defend against a compromised local process running under the same OS `uid` with direct filesystem read access.
3. **IDE Transcript Schema Coupling**:
   Automatic watermark probing (`55% / 72% / 74% / 90%`) and `PreToolUse` transcript guards natively target Gemini/Antigravity `brain/<uuid>/.system_generated/logs/transcript*.jsonl`, while Codex, Claude Code, and ZCode are supported via unified lifecycle hooks, MCP tools, and multi-format batch/incremental ingestion. *Roadmap*: native streaming relay compilers for Claude Code and Codex raw session JSONLs.

For deep-dive architectural invariants and post-mortem case studies from our adversarial RC1 → RC2 audit closure, see **[`docs/ARCHITECTURE_AND_AUDIT_CASES.md`](./docs/ARCHITECTURE_AND_AUDIT_CASES.md)**.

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
│   ├── http-server.mjs             # Standalone 48 MiB local REST server (/api/muse/*)
│   ├── ingestor.mjs                # Streaming 4-client + Zstd + Markdown ingestor
│   ├── lifecycle-hook.mjs          # Unified Gemini & Codex incremental injection hook
│   ├── mcp-server.mjs              # JSON-RPC 2.0 Stdio MCP server (5 whitelisted tools)
│   ├── muse-catalog.mjs            # Catalog aggregator, lineage folding & 4-wing classifier
│   ├── muse-config.mjs             # Fail-safe local config & env loader
│   ├── refine-zh.mjs               # Non-destructive importer cleanup & optional local seeds
│   ├── relay-engine.mjs            # 64 KiB UTF-8 lossless relay compiler & 4+1 spawn gates
│   └── router-core.mjs             # Per-turn vault intersection & path-boundary isolation
├── tests/
│   └── verify-rc2-seal.mjs         # 5-suite / 300+ assertion isolated verification harness
├── .env.example
├── .gitignore
├── LICENSE                         # MIT License
├── package.json                    # 0 dependencies / 0 devDependencies
├── README.md
└── README.zh-CN.md
```

---

## 8. License

Released under the [MIT License](./LICENSE). Copyright (c) 2026 Ruiming Du (DuRuimig).

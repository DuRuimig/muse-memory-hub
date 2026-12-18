# MUSE Memory Hub (`muse-memory-hub`)

[English](./README.md) | **简体中文**

> **零第三方依赖、四舱物理隔离的跨端 AI Agent 记忆总线与 100% 用户原话确定性无损接力引擎。**
> 基于 Node.js 22+ 原生标准库构建（`node:sqlite` WAL + Trigram FTS5、`node:zlib` Zstandard、JSON-RPC 2.0 Stdio MCP），全栈 **`0` 个 npm 依赖**、静默物理内存占用 **`< 26 MiB`**，内置 **5 大隔离测试套件（300+ 项确定性断言）**。

![MUSE 刚体记忆圣瓮与双语手札界面（联动 Olympus 可视化内殿实机画面）](./docs/screenshots/muse-sanctum-urn.png)

---

## 一、解决的核心上下文工程痛点（Why MUSE?）

在同时深度使用多种 AI 编程与科研工具（**Claude Code**、**OpenAI Codex**、**Gemini / Antigravity**、**ZCode**）的长周期研发中，传统 Agent 记忆与上下文压缩方案普遍存在四类结构性失效：

1. **黑盒 LLM 摘要压缩导致约束丢失与草稿幻觉**：
   常规 `/compact` 或大模型对话摘要会在不知不觉中丢弃数学公式细节、命令行参数、边界不变量与否定性指令（如“严禁修改某模块”），甚至将中间报错废稿与最终定稿代码混为一谈。
   - **MUSE 方案**：**零 LLM 幻觉确定性流式提纯（`compileLosslessRelay`）**。以 `64 KiB` 有状态 `StringDecoder('utf8')` 流式解析数 MB 级 IDE 原始 JSONL 日志，物理剥离 `95%+` 的中间工具输出、堆栈废料与重试草稿；在先经 12 类密钥脱敏后，将**用户每一轮全部原话逐字节封存**（完整保留前导缩进、中英文、4 字节 Emoji 与尾部制表符）于 `<!-- MUSE_VERBATIM_USER turn=N bytes=B sha256=... -->` 校验锚点内，并附每轮终版结论与磁盘现存真值文件索引。

2. **工程研发与私密心绪记忆跨场景串味**：
   单一扁平记忆库极易在写代码或跑实验时把私人日记、亲密关系复盘注入上下文，或通过“总条目数减去公开数”泄露私密记忆规模。
   - **MUSE 方案**：**四舱物理隔离 + 单调隐私锁（Monotonic Privacy Lock `0 -> 1`）**。物理划分为 `global_base`（通用协作底座）、`work_research`（科研与工程项目舱）、`personal_inner`（`SANCTUARY` 私密心绪舱，默认锁闭）与 `raw_archive`（四端历史冷归档）。在 `work_code_research` 与 `general_chat` 意图下从 SQL 层硬性屏蔽 `personal_inner`，严格执行**零计数侧信道**（`lockedCount: null`）与**逐字节一致 `404 NOT_FOUND`**；即使上一轮因探讨自我成长解锁了私密舱，下一轮一旦切回写代码，立即在事务内剥离授权（`C01` 每轮交集降级）。

3. **同名模块跨项目串味（`proj-alpha/auth` vs. `proj-beta/auth`）**：
   纯稠密向量检索面对不同仓库下的同名模块（如 `auth`、`train`、`config`）或同标题规则（如《测试运行规范》）极易发生跨项目张冠李戴。
   - **MUSE 方案**：**目录边界严格隔离 + 作用域哈希主键**。`passesProjectScopeIsolation` 对 `proj:/abs/path` 执行 `path.resolve` 目录边界匹配（杜绝 `/workspace/training-notes` 误触 `/workspace/train` 的前缀子串漏洞），维护 23 个泛目录词屏蔽表（禁止 `train`、`test`、`src`、`docs` 等普通英文单词退化唤醒项目记忆），并对捕捉规则采用 `cap:sha1(vault + normScope + cleanTitle)` 独立编码，确保同名规则跨项目读写互不覆盖、零串味。

4. **全量读日志瞬间撑爆上下文 & 异步任务挂起期间抢跑封卷**：
   新窗口 Agent 若直接对旧窗口百 KB 乃至数 MB 的 `transcript_full.jsonl` 调用无界 `read_file`，一次调用即可吞噬 `20 万+` tokens；而当主会话启动后台异步命令或子代理（`invoke_subagent`）短暂进入 `IDLE` 等待唤醒时，常规 `Stop` 钩子若抢跑建新窗，则会漏掉唤醒后的收尾轮次。
   - **MUSE 方案**：**双重运行时护栏**——**`PreToolUse` Fail-Closed 原始日志防爆闸**（拦截单次 `> 45` 行的 `transcript*` 读取并自动重定向至高纯度 `.md` 接力卷轴；`<= 45` 行精确排障放行）+ **`< 2 ms` 真·完全收尾门禁（True Quiescent Idle Guard）**（同步核查在途后台任务、存活子代理 `RUN_STATE_RUNNING` 与 `undelivered/` 高优待投递唤醒，确认连续静默后才通过 4+1 道持久化门禁封卷交接）。

---

## 二、核心系统架构图

```mermaid
flowchart TB
  subgraph Clients["多端 AI Agent 接入层（四端协同）"]
    CC["Claude Code<br/>(MCP + Skill + JSONL)"]
    CX["OpenAI Codex<br/>(UserPromptSubmit Hook + MCP)"]
    GM["Gemini / Antigravity<br/>(PreInvocation / PreToolUse / Stop Hooks + MCP)"]
    ZC["ZCode<br/>(只读 SQLite + 导出记忆同步)"]
  end

  subgraph Guardrails["双重运行时护栏与增量生命周期钩子"]
    LH["双端统一生命周期钩子<br/>(已注入 ID 去重 · 0 重复 Token · AGENTS.md 自动避让)"]
    CG["PreToolUse 原始日志防爆闸<br/>(transcript*.jsonl >45 行无条件 Fail-Closed 拦截)"]
    QG["真·完全收尾门禁 & 自动接力守候器<br/>(<2ms 异步任务/子代理探针 + 4+1 道建窗安全门禁)"]
  end

  subgraph Core["MUSE 核心引擎（0 npm 依赖 · Node.js 22+ 标准库）"]
    MCP["JSON-RPC 2.0 Stdio MCP 服务端<br/>(5 个严格白名单工具)"]
    HTTP["可选独立本地 REST 服务<br/>(--max-old-space-size=48 · 窗口级 SHA-256 能力令牌)"]
    RC["确定性作用域路由器 & 凭据脱敏器<br/>(12 类密钥掩码 + 每轮分舱交集鉴权)"]
    RE["流式无损接力编译器<br/>(64KiB StringDecoder UTF-8 + 逐轮 SHA-256 原话锚点 + 多代谱系折叠)"]
  end

  subgraph Storage["本地主权存储层（0600 严格权限）"]
    DB[("SQLite WAL + Trigram FTS5<br/>• global_base（通用协作底座）<br/>• work_research（proj:/path 严格目录隔离）<br/>• personal_inner（单调隐私锁 privacy_lock=1）<br/>• raw_archive（数据库级原子 FTS5 触发器）")]
    RL["不可变接力卷轴与大文件侧车归档<br/>data/relays/<uuid>.md (.tmp + fsync + .prev)"]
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

## 三、30 秒零依赖快速验证（Quick Start）

**环境要求**：macOS 或 Linux，**Node.js `>= 22.5.0`**（直接使用内置 `node:sqlite` 与 `node:zlib` Zstandard）。无需 `npm install`，无需外部数据库进程，无需任何云端 API Key。

```bash
git clone https://github.com/DuRuimig/muse-memory-hub.git
cd muse-memory-hub

# 1. 一键运行 4 大核心名场面沙箱对比演示（os.tmpdir() 临时库，约 170 ms）
npm run demo

# 2. 运行完整 5 大套件 / 304 项确定性封版回归测试（含 48 MiB 堆压测与 FD 零泄漏校验，约 20 s）
npm test
```

> **零宿主机污染承诺**：`npm run demo` 与 `npm test` 全程在 `os.tmpdir()` 隔离沙箱目录与临时随机端口（`127.0.0.1:0`）内执行，退出前自动清理并强制校验 `./data/` 与 `~/Desktop` **零测试写入**。

---

## 四、MCP 客户端与 Hooks 配置指南

MUSE 通过 [`src/mcp-server.mjs`](./src/mcp-server.mjs) 提供常驻仅 `~10.7 MiB` 的原生 JSON-RPC 2.0 Stdio MCP 服务，严格通过白名单暴露 **5 个工具**：

| MCP 工具名 | 核心职责与安全边界契约 |
| :--- | :--- |
| `memory_auto_route` | 按 `(intent, topic, cwd, session_id)` 执行每轮分舱路由。`work_code_research` 与 `general_chat` 硬性物理隔离 `personal_inner`；缺少真实 `session_id` 时永不解锁私密舱；自动按 `cwd` 目录边界过滤 `proj:*`。 |
| `memory_search_history` | 基于 SQLite `trigram` FTS5（`>= 3` 字符毫秒级中英子串匹配）与参数化 `LIKE`（`1~2` 字符）检索四端归档。MCP 入口强制 `callerAllowInner: false`，未获当前会话私密授权时传入 `includePersonalInner: true` 绝不可越权提权。 |
| `memory_capture_signal` | 先经 `redactSecrets` 清洗 12 类私钥/API Key/Bearer 凭据并限制 `<= 2,400` 字，按规范化 `project_scope` 计算 SHA-1 幂等主键并遵守单调 `privacy_lock`。 |
| `memory_refresh_archive` | 在 SQLite 写事务外分批流式扫描本地 Codex（`.jsonl` + `.jsonl.zst`，带 `32 MiB` 解压炸弹上限）、Claude Code、Gemini、ZCode 及可选 `MUSE_OBSIDIAN_DIRS` 笔记，校验 FTS5 双向零差集，仅返回公开条目统计。 |
| `memory_get_handoff` | 校验规范 UUID 及最多 64 代祖先链隐私状态（任一祖先含私密锁统一抛 `未找到对应记忆条目`），默认 `includeMarkdown: false` 返回卷轴路径、`relaySha256` 与逐轮校验计数，引导 Agent 按需精读卷轴文件。 |

### 1. Claude Code 配置（`~/.claude.json` 或项目 `.mcp.json`）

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

### 2. OpenAI Codex 配置（`~/.codex/config.toml` 与 `~/.codex/hooks.json`）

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

### 3. Gemini CLI / Antigravity 配置（`~/.gemini/config/mcp_config.json`）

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

> **防损原子配置巡检工具**：MUSE 内置手写 TOML 状态机语法校验器与 3 代滚动备份原子落盘同步器（遇到用户损坏的配置文件立即 `PARSE_ABORT_ERROR` 中止保护，绝不暴力覆盖）：
> ```bash
> node --no-warnings src/adapter-sync.mjs inspect
> ```

### 4. 本地个性化扩展（可选，100% 脱离源码硬编码）

公开版仓库不含任何个人路径或内置私人种子卡片。如需挂载本地 Markdown / Obsidian 笔记目录、扩展项目别名或导入自定义种子记忆：
1. 复制 [`config/muse.config.example.json`](./config/muse.config.example.json) 为 `config/muse.config.local.json`（已被 `.gitignore` 忽略），或设置环境变量 `MUSE_OBSIDIAN_DIRS`；
2. 复制 [`config/seeds.example.json`](./config/seeds.example.json) 为 `config/seeds.local.json`（已被 `.gitignore` 忽略），执行 `npm run ingest`。

---

## 五、核心工程设计取舍（Trade-Offs）

| 架构决策维度 | MUSE 采用的机制 | 工程权衡依据 |
| :--- | :--- | :--- |
| **长会话跨窗交接** | 确定性流式提纯 + 逐轮 `SHA-256` 用户原话锚点 | 彻底消除黑盒 LLM 摘要压缩的延迟、Token 成本与约束幻觉；在剥离 `95%~99%` 工具日志废料的同时，数学级保证用户原话 `100%` 零篡改。 |
| **热路径检索引擎** | SQLite WAL + `FTS5(tokenize='trigram')` + 目录边界过滤器 | 在 `< 48 MiB` V8 堆约束下实现 `< 2 ms` 检索延迟，无需下载百 MB 向量模型权重，原生支持中英文任意子串匹配；配合 SQLite `AFTER INSERT/UPDATE/DELETE` 触发器根除孤儿索引。 |
| **桌面阅览 vs. 会话鉴权** | 物理分表：`ui_window_tokens`（窗口短期能力令牌）vs. `session_scopes` | 彻底闭合多窗口并发侧信道（`C01`）：在可视化界面临时解锁阅览私密手札，绝不会污染后台并发运行的任何代码 Agent 会话。 |
| **第三方依赖策略** | 全栈 `0` npm 依赖（纯 Node.js 22 标准库自研） | 零供应链投毒攻击面，多年后 `git clone` 仍可零构建一步运行，且在 `--max-old-space-size=48` 极限堆上限下内存曲线完全可预测。 |

---

## 六、已知边界与演进路线图（Limitations & Roadmap）

我们坚持诚实界定每一项机制的能力边界，不夸大适用范围：

1. **词法级 Trigram FTS5 与稠密语义检索的边界**：
   当前热路径刻意采用确定性 `trigram` FTS5 + 作用域/关键词加权而非稠密向量检索（Dense Embeddings），以换取 `< 2 ms` 钩子响应、零模型体积与零跨项目语义幻觉。代价是当查询词与历史原文完全无字面子串交集（纯近义词改写）时无法召回。*演进方向*：规划可选的离线混合重排插件（如基于 `sqlite-vec` 的冷归档语义召回），但严格限定在已通过 `(vault, project_scope)` 确定性鉴权过滤后的子集内执行。
2. **单机同 UID 威胁模型边界**：
   数据库 `0600` 权限、窗口级 SHA-256 能力令牌与本地 `Origin` / `X-Olympus-UI` 校验，旨在防御跨 AI 会话上下文串味、浏览器跨站请求探测与私密计数侧信道；**不声称**防御已获得当前操作系统同一 `uid` 任意文件读取权限的本地恶意进程。
3. **自动水位探针与客户端日志格式耦合边界**：
   `55% / 72% / 74% / 90%` 自动水位探针与 `PreToolUse` 日志防爆闸原生针对 Gemini / Antigravity `brain/<uuid>/.system_generated/logs/transcript*.jsonl` 设计；Claude Code、Codex 与 ZCode 当前通过统一生命周期钩子、5 个 MCP 工具与多格式流式归档器协同工作。*演进方向*：为 Claude Code 与 Codex 原生会话 JSONL 扩展同构的逐轮 SHA-256 无损接力卷轴编译器。

关于核心状态机不变量及 RC1 → RC2 独立对抗性代码审计的 **4 个典型工程缺陷闭环案例**，详见 **[`docs/ARCHITECTURE_AND_AUDIT_CASES.md`](./docs/ARCHITECTURE_AND_AUDIT_CASES.md)**。

---

## 七、开源许可（License）

本项目采用 [MIT License](./LICENSE) 开源。Copyright (c) 2026 Ruiming Du (DuRuimig)。

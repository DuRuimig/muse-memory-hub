# MUSE Memory Hub (`muse-memory-hub`)

[English](./README.md) | **简体中文**

MUSE 将 Claude Code、Codex、Gemini 和 ZCode 的本地会话编入 SQLite 索引。编码助手可以按项目检索历史决策，Gemini/Antigravity 还可以导出精简的 Markdown 交接文件。

用 `npm run demo` 即可体验合成示例。下图为可选的 Olympus 界面，本仓库提供记忆服务、命令行工具与钩子。

![MUSE 刚体记忆圣瓮与双语手札界面（联动 Olympus 可视化内殿实机画面）](./docs/screenshots/muse-sanctum-urn.png)

---

## 一、演示验证了什么

1. **分区权限**。同一会话从个人话题切回编程后，路由结果会排除私密记录。四个分区共用一个 SQLite 数据库，界面授权和助手授权分表记录。
2. **项目边界**。两个仓库都有 `auth` 模块，路由器根据目录选择相应规则，并检查名称前缀相同的相邻目录。
3. **会话交接**。编译器按 64 KiB 分块读取 JSONL，过滤工具日志，替换命中规则的凭据，再对导出的用户文本计算 SHA-256。演示检查两段消息，包括末尾制表符及模拟凭据的替换结果。
4. **日志读取**。Gemini/Antigravity 的 `PreToolUse` 钩子对匹配日志路径的 `read_file` 和 `view_file` 请求检查范围。未指定范围或跨度超过 45 行时拒绝读取。自动交接还会检查未结束的任务。

演示脚本重复[合成样本](./examples/synthetic-sessions/long-debug-session.gemini.jsonl)中的诊断日志。一次运行中，**275.0 KiB 的 JSONL** 导出为 **3.4 KiB 的 Markdown**，导出文件的字节数减少 **98.8%**，未计附属文件。演示另列 **99.7%**，用样本预置的 248,000 个词元作为基准，与按输出字符数估算的约 831 个词元比较。这个比例不能说明实际模型用量或费用。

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
    LH["生命周期钩子<br/>记忆 ID 和项目指令去重"]
    CG["Gemini 日志读取检查<br/>每次最多 45 行"]
    QG["自动交接检查<br/>未完成任务与子代理状态"]
  end

  subgraph Core["MUSE 核心引擎（0 npm 依赖 · Node.js 标准库）"]
    MCP["JSON-RPC 2.0 Stdio MCP 服务端<br/>(5 个严格白名单工具)"]
    HTTP["可选独立本地 REST 服务<br/>(--max-old-space-size=48 · 窗口级 SHA-256 能力令牌)"]
    RC["确定性作用域路由器 & 凭据脱敏器<br/>(12 类密钥掩码 + 每轮分舱交集鉴权)"]
    RE["流式接力编译器<br/>UTF-8 解码与脱敏文本 SHA-256 校验"]
  end

  subgraph Storage["本地主权存储层（0600 严格权限）"]
    DB[("SQLite WAL + Trigram FTS5<br/>• global_base（通用协作底座）<br/>• work_research（proj:/path 严格目录隔离）<br/>• personal_inner（单调隐私锁 privacy_lock=1）<br/>• raw_archive（数据库级原子 FTS5 触发器）")]
    RL["Markdown 交接文件与大文件侧车归档<br/>data/relays/<uuid>.md (.tmp + fsync + .prev)"]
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

## 三、快速验证

实测环境为 macOS arm64、**Node.js 26.4.0**。`engines` 按内置 [SQLite](https://nodejs.org/api/sqlite.html) 和 [Zstandard](https://nodejs.org/api/zlib.html) 的可用版本声明，其他版本与系统尚未逐一验证。以下命令无需安装 npm 包或提供 API 密钥。

```bash
git clone https://github.com/DuRuimig/muse-memory-hub.git
cd muse-memory-hub

# 运行四个合成示例
npm run demo

# 运行独立回归测试
npm test
```

演示使用临时文件。独立测试请保持 `OLYMPUS_ROOT` 未设置。一次独立运行通过 5 套测试，执行 304 次断言，其中包含循环中的重复检查。文件描述符检查报告 `leakedFds = 0`。

**可选联合测试**。指定 `OLYMPUS_ROOT` 并提供 Playwright 和 Chromium 后可增加界面检查。脚本还可能采样本机已有的 macOS 守护进程。一次联合运行中，该进程与临时总线的 10 秒平均合计占用为 64.51 MiB，超过 55 MiB 的测试阈值，该轮未通过。[工程记录](./docs/ARCHITECTURE_AND_AUDIT_CASES.md)说明了各指标的测量范围。

---

## 四、MCP 客户端与 Hooks 配置指南

[MCP 服务](./src/mcp-server.mjs)通过标准输入输出提供五个工具。

| MCP 工具名 | 核心职责与安全边界契约 |
| :--- | :--- |
| `memory_auto_route` | 按 `(intent, topic, cwd, session_id)` 执行每轮分舱路由。`work_code_research` 与 `general_chat` 按权限排除 `personal_inner`；缺少 `session_id` 时默认锁定私密舱；自动按 `cwd` 目录边界过滤 `proj:*`。 |
| `memory_search_history` | 基于 SQLite `trigram` FTS5（`>= 3` 字符中英子串匹配）与参数化 `LIKE`（`1~2` 字符）检索四端归档。MCP 入口强制 `callerAllowInner: false`，`includePersonalInner: true` 还需当前会话具备私密访问权限。 |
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

> 修改客户端配置前，可先检查本地接入情况。
> ```bash
> node --no-warnings src/adapter-sync.mjs inspect
> ```

### 4. 本地扩展

导入 Markdown、Obsidian 笔记或自定义记忆前，请先检查本地数据来源。
1. 复制 [`config/muse.config.example.json`](./config/muse.config.example.json) 为 `config/muse.config.local.json`（已被 `.gitignore` 忽略），或设置环境变量 `MUSE_OBSIDIAN_DIRS`；
2. 复制 [`config/seeds.example.json`](./config/seeds.example.json) 为 `config/seeds.local.json`（已被 `.gitignore` 忽略），执行 `npm run ingest`。

---

## 五、核心工程设计取舍（Trade-Offs）

| 架构决策维度 | MUSE 采用的机制 | 工程权衡依据 |
| :--- | :--- | :--- |
| 会话交接 | 流式提取并校验脱敏后的文本 | 无需调用模型。被过滤的内容无法从 Markdown 还原。 |
| 检索 | SQLite FTS5 与目录过滤 | 在本地运行，召回结果取决于用词和项目路径。 |
| 授权 | `ui_window_tokens` 和 `session_scopes` 分表记录 | 界面解锁不会自动授予编程会话相同权限。 |
| 依赖 | Node.js 内置模块 | 独立运行无需安装 npm 包。需注意运行时版本，可选界面测试另需浏览器工具。 |

---

## 六、已知边界与演进路线图（Limitations & Roadmap）

1. **词法级 Trigram FTS5 与稠密语义检索的边界**：
   检索依赖字符片段和关键词权重。若记录中只写了“登录”，搜索“身份验证”可能找不到它。
2. **单机同 UID 威胁模型边界**：
   同一系统账号下的进程可能直接读取数据库及导出文件。规则脱敏也可能漏掉个人信息或未知格式的凭据，公开前需另行检查。
3. **自动水位探针与客户端日志格式耦合边界**：
   目前原生接力编译和日志读取检查面向 Gemini/Antigravity。其他客户端可使用归档或 MCP 工具，钩子支持各有差异。客户端日志格式变化可能影响提取结果。

另见[四个工程案例与回归验证](./docs/ARCHITECTURE_AND_AUDIT_CASES.md)。

---

## 七、开源许可（License）

本项目采用 [MIT License](./LICENSE) 开源，开发过程中使用了 AI 编程工具辅助。Copyright (c) 2026 Ruiming Du (DuRuimig)。

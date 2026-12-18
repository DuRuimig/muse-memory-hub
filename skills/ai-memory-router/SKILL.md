---
name: ai-memory-router
description: Local memory routing for Gemini, Codex, ZCode and Claude. Use this skill for scoped history searches, Gemini handoffs, authorized personal context or durable memory updates. Check client hook configuration before assuming automatic injection.
---

# 本地记忆与会话交接路由器（MUSE）

根据当前任务和客户端能力检索相关项目记录。已由钩子注入的内容无需重复读取，工程任务排除私密分区。

## 一、分区路由

1. **科研、编程与日常对话（默认零手动调用）**
   - 正确配置后，Gemini 的 `PreInvocation` 和 Codex 的 `UserPromptSubmit` 钩子可注入 `global_base` 与当前目录匹配的 `work_research` 条目。
   - **重要节流原则**：若当前会话已由钩子注入 `[III · MUSE 增量分舱记忆 ...]` 或仅做常规代码/科研任务，**不要重复调用 `memory_auto_route`**，避免重复拉取 JSON 消耗首轮上下文。

2. **情感、关系、自我成长或人格化设计（主动解锁 `personal_inner`）**
   - 触发场景：用户谈及情绪状态、亲密关系、自我复盘，或设计强绑定个人性格的 IP / 职业决策。
   - 自动唤醒：无需用户提醒，调用 `ai-memory-hub` MCP 的 `memory_auto_route`（传入 `intent: "personal_emotion_growth"` 或 `"personal_tailored_design"`、`topic`、`session_id`）解锁 `personal_inner`。

## 二、Gemini 会话交接与四端历史检索

- **跨窗口续聊（避免直接整篇读取旧 `transcript*.jsonl`）**
  - 当用户在新窗口要求继承上一个（或指定 `conversation://...`）窗口继续工作时，直接调用 `memory_get_handoff`（传入 `conversation_id`，不传则自动定位最近活跃的上一窗口），或直接读取其返回的 `data/relays/<cid>.md` 接力卷轴。
  - Gemini/Antigravity 接力文件会过滤部分工具日志并对识别出的凭据脱敏。SHA-256 仅校验处理后的用户段落，缺失或歧义内容需核对原始材料，代码状态以磁盘文件为准。
- **跨四端（Codex / ZCode / Claude / Gemini）历史搜索**：调用 `memory_search_history`（工程模式下保持 `includePersonalInner: false`）。

## 三、持续习惯捕捉

- 当用户明确提出跨会话新要求、纠正行为或确认新环境事实，调用 `memory_capture_signal` 写入对应分舱（`project_scope` 填写准确项目名如 `proj:/workspace/proj-alpha` 或 `muse-memory-hub` 以确保严格项目隔离）。严禁写入原始长篇聊天或密钥凭据。

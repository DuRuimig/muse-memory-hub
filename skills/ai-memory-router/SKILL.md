---
name: ai-memory-router
description: Local 4-vault memory & lossless session relay router (MUSE) across Gemini, Codex, ZCode, and Claude. Note that Gemini PreInvocation and Codex UserPromptSubmit hooks already auto-inject global_base + work_research incrementally; activate this skill ONLY when unlocking personal_inner (personal emotions/relationships/inner growth/persona IP), searching cross-client history, retrieving a previous conversation's lossless relay scroll, or capturing a durable new user rule.
---

# 本地四舱记忆与无损接力路由器（III · MUSE / AI Memory Hub）

本技能确保跨模型与跨窗口切换时继承用户习惯、项目状态与上一窗口完整原话细节，同时**物理防止工程任务与个人私密心绪记忆串味，杜绝重复注入浪费上下文**。

## 一、零冗余自动分舱（Gemini `PreInvocation` 与 Codex `UserPromptSubmit` 已自动托管常规路由）

1. **科研、编程与日常对话（默认零手动调用）**
   - Gemini (`~/.gemini/config/hooks.json` `PreInvocation`) 与 Codex (`~/.codex/hooks.json` `UserPromptSubmit`) 钩子已在会话首轮自动完成 `global_base`（自动剔除已在 `AGENTS.md` 常驻的重复条目）+ 当前 `cwd` 匹配的 `work_research` 增量注入，并物理屏蔽 `personal_inner`。
   - **重要节流原则**：若当前会话已由钩子注入 `[III · MUSE 增量分舱记忆 ...]` 或仅做常规代码/科研任务，**不要重复调用 `memory_auto_route`**，避免重复拉取 JSON 消耗首轮上下文。

2. **情感、关系、自我成长或人格化设计（主动解锁 `personal_inner`）**
   - 触发场景：用户谈及情绪状态、亲密关系、自我复盘，或设计强绑定个人性格的 IP / 职业决策。
   - 自动唤醒：无需用户提醒，调用 `ai-memory-hub` MCP 的 `memory_auto_route`（传入 `intent: "personal_emotion_growth"` 或 `"personal_tailored_design"`、`topic`、`session_id`）解锁 `personal_inner`。

## 二、跨窗口「去废料 · 100% 原话无损接力」与四端历史检索

- **跨窗口无损续聊（严禁直接 `read_file` 读取旧窗口百 KB `transcript*.jsonl`）**：
  - 当用户在新窗口要求继承上一个（或指定 `conversation://...`）窗口继续工作时，直接调用 `memory_get_handoff`（传入 `conversation_id`，不传则自动定位最近活跃的上一窗口），或直接读取其返回的 `data/relays/<cid>.md` 接力卷轴。
  - 接力卷轴已剔除 `95%+` 的中间废代码草稿、报错日志与作废预览图，**100% 一字不漏保留用户全部原话 + AI 每轮终版结论 + 磁盘现存终版代码路径**。代码实现真值一律以磁盘现存文件为准。
- **跨四端（Codex / ZCode / Claude / Gemini）历史搜索**：调用 `memory_search_history`（工程模式下保持 `includePersonalInner: false`）。

## 三、持续习惯捕捉

- 当用户明确提出跨会话新要求、纠正行为或确认新环境事实，调用 `memory_capture_signal` 写入对应分舱（`project_scope` 填写准确项目名如 `proj:/workspace/proj-alpha` 或 `muse-memory-hub` 以确保严格项目隔离）。严禁写入原始长篇聊天或密钥凭据。

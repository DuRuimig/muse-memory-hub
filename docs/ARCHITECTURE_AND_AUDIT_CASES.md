# MUSE 核心架构契约与对抗性审计缺陷闭环案例集

> **Architecture Contracts & Post-Mortem Audit Closure Cases (RC1 → RC2 → v1.0.1)**
> 本文档提炼自 MUSE 跨模型对抗性代码审计与 `verify-rc2-seal.mjs`（5 大套件 / 34 项审计编号 / 300+ 项确定性断言）的真实工程闭环记录，所有示例路径与标识符均采用通用脱敏沙箱命名。

---

## 一、核心工程不变量（Core Architectural Invariants）

MUSE 在架构设计层强制执行以下 5 条可量化、可由自动化测试证伪的底层不变量：

1. **零供应链依赖与 `48 MiB` V8 老生代堆上限（`C11`）**：
   - `package.json` 严格保持 `0 dependencies` / `0 devDependencies`。
   - 独立 HTTP 服务与流式接力编译器在 `--expose-gc --max-semi-space-size=2 --max-old-space-size=48` 下运行；面对 `4.5 MiB`（`850` 轮对话 + 单行 `2.6 MiB` 巨型工具输出）的压力日志，实测编译峰值 `heapUsed` 仅 `~18.5 MiB`，GC 后稳态 `< 10 MiB`，静默物理内存 `ri_phys_footprint` `~25.3 MiB`。
2. **单调隐私锁与零侧信道（`C02 / C03 / C10 / M01`）**：
   - `memory_items`、`sessions`、`relay_manifests` 三表均维护 `privacy_lock INTEGER NOT NULL DEFAULT 0`。
   - 状态转移仅允许 `0 -> 1` 单调升级（`MAX(privacy_lock, excluded.privacy_lock)`）：无论是全量重扫、中途转向私密话题的工程会话增量同步，还是手工归入 `SANCTUARY`，一旦加锁，任何降级请求均以 `400 MONOTONIC_PRIVACY_LOCK` 拒绝。
   - 未解锁态下，公开聚合接口强制置 `lockedCount = null`、`wingCounts.sanctuary = null`，且 `totalDatabaseMemories === unlockedCount`（消除总数减法反推侧信道）；访问私密对象或祖先链（最多追溯 64 代）含私密节点的接力卷轴，一律返回与不存在对象逐字节一致的 `404 NOT_FOUND`。
3. **每轮会话交集鉴权与跨项目路径边界（`C01 / M02`）**：
   - 每次 `autoRouteMemories` 在 `BEGIN IMMEDIATE` 事务中重新计算 `nextPersonal = Boolean(hasRealSessionId && intentAllowsInner && sessionGrantInner)`。缺少真实 `session_id` 或下一轮意图切回 `work_code_research` / `general_chat` 时，立即剥离私密舱权限并覆写 `session_scopes.personal_inner = 0`。
   - 路径型作用域 `proj:/abs/path` 强制校验规范化目录边界 `normCwd === normProj || normCwd.startsWith(normProj + '/')`，配合 23 个泛目录词屏蔽表与作用域 SHA-1 捕捉主键，杜绝同名模块跨项目串味。
4. **落盘前全链路凭据掩码清洗（`M12`）**：
   - 所有记忆捕捉、四端会话摄取、路由审计日志与无损接力卷轴在写入磁盘或 SQLite 前，统一经 `redactSecretsWithCount` 清洗 12 类敏感凭据（PEM 私钥、`sk-*`、`AIza*`、`ghp_*`、`github_pat_*`、`AKIA*`、`xox*-*`、`Bearer`、URL 内嵌密码及键值型 `api_key/secret/password`）。
5. **原子文件发布与数据库写事务 I/O 剥离（`M06 / M09 / M18`）**：
   - 接力卷轴与四端客户端配置同步一律采用 `.tmp.<pid>` 写入 + `fsyncSync` + 读回校验 + `.prev`/`.bak` 备份 + `renameSync` 原子替换；全量历史摄取将全部磁盘与 Zstd 解压 I/O 移出 SQLite 写事务，按 50 条短事务分批提交，杜绝长事务锁库。

---

## 二、典型工程缺陷闭环案例（Discovery → Root Cause → Fix → Verification）

### 案例 1：跨 `64 KiB` 流式切块截断多字节 UTF-8 字符产生 `U+FFFD` 乱码（Audit ID: `C06`）

- **问题发现**：
  在 RC1 对超长中英文混合 JSONL 会话日志执行 `64 KiB` 定长缓冲区流式扫描时，偶发出现个别汉字或 4 字节 Emoji 变成替换符 ``（`U+FFFD`），导致卷轴中的用户原话 SHA-256 与原始输入不一致，违反“100% 逐字节无损原话”契约。
- **根因定位**：
  旧版流式读取器对每次 `fs.readSync(fd, buf, 0, 65536, pos)` 读出的裸 `Buffer` 直接调用 `buf.subarray(0, bytesRead).toString('utf8')`。UTF-8 中汉字占 3 字节、Emoji 占 4 字节；当某个多字节字符恰好横跨第 `65,536` 字节块边界时，前半部分尾字节与后半部分首字节被拆成两次孤立解码，V8 解码器各自输出 `U+FFFD`。此外，旧版提取 `<USER_REQUEST>` 时调用了 `.trim()`，意外抹除了用户原话首尾有意义的缩进空格与制表符。
- **修复方案**：
  1. 在 [`src/relay-engine.mjs`](../src/relay-engine.mjs)（`streamJsonlFileSync`）与 [`src/ingestor.mjs`](../src/ingestor.mjs)（`streamJsonlLinesSync`）中引入 Node 标准库有状态解码器 `new StringDecoder('utf8')`：跨块未完结的残余 UTF-8 字节自动暂存于解码器内部状态机，与下一块首字节拼接后再输出完整码点，流结束时调 `decoder.end()` 冲刷尾块。
  2. 重构 `extractVerbatimUserPrompt`：仅剥离外层包装标签自带的单换行 `<USER_REQUEST>\r?\n` 与 `\r?\n</USER_REQUEST>`，严禁 `.trim()`，对每轮提取结果记录精确字节数与 `SHA-256` 锚点。
- **自动化验证**：
  [`tests/verify-rc2-seal.mjs`](../tests/verify-rc2-seal.mjs) **Suite 2** 构造 `2,500` 行、`> 260 KiB` 含密集 3 字节汉字与 4 字节 Emoji（`🧪🧬🏛️✨`）及首尾空白/制表符的 JSONL 文件，连续跨越 4 个以上 `64 KiB` 边界流式解析，实测 **`2500 / 2500` 行逐字符精确相等，`U+FFFD` 计数严格为 `0`**。

---

### 案例 2：桌面端阅览解锁全局 `90s` 补丁导致并发代码会话串窗越权（Audit ID: `C01`）

- **问题发现**：
  RC1 架构交叉审查发现：当用户在可视化桌面窗口点击解锁 `SANCTUARY`（私密心绪舱）阅览个人手札时，旧逻辑向 `hub_state` 写入了一条有效期 `90 秒` 的全局 `pending_session_patch`。若在这 90 秒窗口内，后台另一个终端恰好启动了一条新的代码研发会话（`work_code_research`），该代码会话可能误消费这条未绑定目标会话 ID 的全局补丁，导致私密记忆泄漏至工程上下文。
- **根因定位**：
  将“人类在 UI 窗口中的短期阅览授权”与“某个具体 AI 会话的上下文注入授权”混用在同一套全局状态键上，缺少**主体绑定（Subject Binding）**与**职责分表**。
- **修复方案**：
  1. **物理分表（[`src/db.mjs`](../src/db.mjs) + [`src/auth-policy.mjs`](../src/auth-policy.mjs)）**：新增专用于桌面/HTTP 阅览端的 `ui_window_tokens` 表（仅落盘 32 字节随机令牌的 `SHA-256` 哈希、窗口 ID 与默认 15 分钟过期时间戳 `expires_ms`），彻底删除全局 `pending_session_patch`。窗口解锁仅更新该 `X-Muse-Window-Token` 对应的 `allow_inner = 1`，绝不触碰 AI 会话的 `session_scopes`。
  2. **定向绑定与每轮交集降级（[`src/router-core.mjs`](../src/router-core.mjs)）**：`toggleVaultSwitch` 对任何未显式绑定 `targetClient + targetSessionId` 的私密舱开启请求直接抛出 `UNBOUND_PERSONAL_INNER_FORBIDDEN`；AI 路由热路径每轮强制按当前意图取交集，一旦切回工程意图立即清零 `session_scopes.personal_inner`。
- **自动化验证**：
  `verify-rc2-seal.mjs` **Suite 1** 同时签发 `Window A`（已解锁）与 `Window B`（锁定）双令牌，并发发起无令牌请求、跨项目科研会话 B、日常会话 C、无 `session_id` 情感请求及会话内“心绪轮 → 代码轮”切换，全链路HTTP + 5 个 MCP 工具实测私密金丝雀 `CANARY_PRIV_RC2_9F3A` **泄漏数为 `0`**。

---

### 案例 3：异步后台任务/子代理挂起期间宿主短暂 `IDLE` 诱发抢跑封卷（True Quiescent Idle Guard）

- **问题发现**：
  当长会话上下文水位达到 `>= 90%` 且在当前回合启动了后台耗时命令（`run_command` 异步任务、`schedule` 定时器）或异步子代理（`invoke_subagent`）时，主会话在等待子任务完成通知期间会被宿主短暂标记为 `RUN_STATE_IDLE` 并触发 `Stop` 钩子。旧版自动接力器见到 `RUN_STATE_IDLE` 立即封卷派生新窗口并将旧窗改标 `[已接力可删]`，导致子代理完工唤醒主会话后的最终汇总轮次未被收入接力卷轴。
- **根因定位**：
  仅检查主会话顶层 `runState === 'RUN_STATE_IDLE'` 属于“表观空闲（Apparent Idle）”，未区分“回合真正结束（True Quiescence）”与“挂起等待异步 I/O 或子代理回调（Suspended on Async Activity）”。
- **修复方案**：
  1. 在 [`src/relay-engine.mjs`](../src/relay-engine.mjs) 实现 `< 2 ms` 纯本地同步文件系统探针 `inspectConversationAsyncActivitySync`：扫描会话 `.system_generated/{tasks,steps,messages}` 目录，精准识别在途非守护后台命令（区分中途 `"Background command is still running..."` 提醒与终态退出回执，豁免 `IsDaemon: true` 常驻服务）、`messages/undelivered/` 高优待投递唤醒消息及 `900 ms` 唤醒过渡窗口；并联动 `inspectConversationQuiescence` 实时核查 `SUBAGENT_STATE_ALIVE` 子代理是否处于 `RUN_STATE_RUNNING`。
  2. 在 `< 99%` 水位区间若检测到任一活跃异步项，`processRelayJob` 自动将租约无损退回 `pending`（`deferred: true`，零消耗重试次数），由 [`src/auto-relay-watcher.mjs`](../src/auto-relay-watcher.mjs) 持续守候至连续两次静默确认后再执行 **Gate 0 → Gate 4** 封卷交接；仅当水位触及 `>= 99%` 极限阈值时允许应急保底建窗，同时强制置 `canSafelyDeleteOld = false` 绝不误标旧窗可删。
- **自动化验证**：
  `verify-rc2-seal.mjs` **Suite 3** 完整模拟后台命令运行中、子代理存活运行中、待投递唤醒消息及 `>= 99%` 应急阈值场景，验证抢跑率为 `0` 且收尾后自动派生幂等收敛。

---

### 案例 4：手工维护全文索引遗留孤儿行 & 大文件流中途断连泄漏 FD（Audit IDs: `M08 / M10`）

- **问题发现**：
  1. `M08`：在多代连续接力会话执行拓扑折叠（`merged_into` 更新）或黑名单清理时，早期业务代码在多处分散手工执行 `DELETE FROM sessions_fts`，因分支遗漏导致 `sessions_fts` 残留已折叠旧会话的孤儿索引行。
  2. `M10`：HTTP 静态流在客户端刚收到首包即调用 `req.destroy()` 取消连接时，早期 `rs.pipe(res)` 未监听响应流提前关闭事件，导致底层文件描述符（FD）延迟释放甚至累积泄漏。
- **根因定位**：
  1. 应用层多入口手工双写主表与 FTS5 虚表违反单一真值源（Single Source of Truth）原则；
  2. Node.js 传统 `.pipe()` 在下游 socket 异常销毁时不会自动销毁上游 `fs.ReadStream`。
- **修复方案**：
  1. **数据库级原子触发器（[`src/db.mjs`](../src/db.mjs)）**：建立 `trg_sessions_ai`（`AFTER INSERT`）、`trg_sessions_ad`（`AFTER DELETE`）、`trg_sessions_au`（`AFTER UPDATE`）三条 SQLite 触发器，仅当 `NEW.merged_into = ''` 时自动向 `sessions_fts` 写入索引，任何折叠或删除操作由 SQLite 引擎在同一原子事务内同步清理 FTS 行；并在 `runDatabaseIntegrityMigration` 与 `runFullIngest` 末尾执行双向差集零容忍核验。
  2. **流生命周期闭环（[`src/http-server.mjs`](../src/http-server.mjs)）**：重构为 `rs.once('open')` + `stream.pipeline(rs, res, cb)` + `res.on('close', () => { if (!rs.destroyed) rs.destroy(); })`。
- **自动化验证**：
  - `verify-rc2-seal.mjs` **Suite 4** 故意向 `sessions_fts` 注入幽灵孤儿行后运行全量摄取与迁移，实测 **`orphan = 0, missing = 0, duplicate = 0`**；
  - `verify-rc2-seal.mjs` **Suite 5** 在 `--max-old-space-size=48` 子进程内连续发起 **25 次**读首块即 `req.destroy()` 的并发中断压测，子进程打开 FD 数从基线 `20` 精确回到 `20`（**`leakedFds = 0`**）。

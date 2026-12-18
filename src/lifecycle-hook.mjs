#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openHubDb, classifyVaultByContentAndPath } from './db.mjs';
import { isValidCanonicalUuid } from './auth-policy.mjs';
import { autoRouteMemories } from './router-core.mjs';
import {
  compileLosslessRelay,
  enqueueRelayJob,
  fastReadLatestTokenWatermark
} from './relay-engine.mjs';

const HOME = homedir();
const __dirname = dirname(fileURLToPath(import.meta.url));
const WATCHER_SCRIPT = join(__dirname, 'auto-relay-watcher.mjs');
const AUTO_HANDOFF_RATIO = 0.90;
const WATCHER_ARM_RATIO = 0.74; // Arm post-turn idle watcher once >= 74% so single-turn jumps (e.g. 80% -> 98%) are caught immediately!
const RECOMPILE_MIN_DELTA_BYTES = 32768;

function parseWatcherPidRecord(rawVal = '') {
  if (!rawVal) return { pid: 0, immediate: false };
  const asNum = Number(rawVal);
  if (Number.isInteger(asNum) && asNum > 0) {
    return { pid: asNum, immediate: false };
  }
  try {
    const obj = JSON.parse(rawVal);
    return {
      pid: Number(obj?.pid) || 0,
      immediate: Boolean(obj?.immediate)
    };
  } catch {
    return { pid: 0, immediate: false };
  }
}

/**
 * Atomically checks liveness & spawns detached `auto-relay-watcher.mjs` with PID registered
 * inside SQLite `BEGIN IMMEDIATE` (closes M03, C07).
 */
function ensurePostTurnIdleWatcher(db, convId, { immediate = false } = {}) {
  if (!isValidCanonicalUuid(convId)) return false;
  const normCid = convId.trim().toLowerCase();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const jobDone = db
        .prepare(`SELECT status FROM relay_jobs WHERE source_cid = ?`)
        .get(normCid);
      if (jobDone?.status === 'completed') {
        db.exec('COMMIT');
        return false;
      }

      const doneRow = db
        .prepare(`SELECT value_json FROM hub_state WHERE key = ?`)
        .get(`auto_handoff_child:${normCid}`);
      if (doneRow?.value_json) {
        try {
          const info = JSON.parse(doneRow.value_json);
          if (info?.childConversationId) {
            db.exec('COMMIT');
            return false;
          }
        } catch {}
      }

      const pidRow = db
        .prepare(`SELECT value_json FROM hub_state WHERE key = ?`)
        .get(`auto_watcher_pid:${normCid}`);
      if (pidRow?.value_json) {
        const existing = parseWatcherPidRecord(pidRow.value_json);
        if (existing.pid > 0) {
          let isAlive = false;
          try {
            process.kill(existing.pid, 0);
            isAlive = true;
          } catch {
            isAlive = false;
          }
          if (isAlive && (!immediate || existing.immediate)) {
            db.exec('COMMIT');
            return false;
          }
        }
      }

      const args = ['--no-warnings', WATCHER_SCRIPT, normCid];
      if (immediate) args.push('--immediate');

      const child = spawn(process.execPath, args, {
        detached: true,
        stdio: 'ignore'
      });
      child.unref();

      if (child.pid && child.pid > 0) {
        db.prepare(`
          INSERT INTO hub_state (key, value_json, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
        `).run(
          `auto_watcher_pid:${normCid}`,
          JSON.stringify({ pid: child.pid, immediate: Boolean(immediate), ts: nowMs }),
          nowIso
        );
      }

      db.exec('COMMIT');
      return Boolean(child.pid && child.pid > 0);
    } catch {
      try { db.exec('ROLLBACK'); } catch {}
      return false;
    }
  } catch {
    return false;
  }
}

function isCodeOrResearchWorkspace(cwd = '') {
  const norm = String(cwd || '').trim().replace(/\/+$/, '');
  if (!norm || norm === HOME || norm === join(HOME, 'Desktop') || norm === join(HOME, 'Downloads')) {
    return false;
  }
  const markers = [
    '.git', 'package.json', 'pyproject.toml', 'requirements.txt',
    'Cargo.toml', 'go.mod', 'CMakeLists.txt', 'Makefile', '.sci-skills', 'src'
  ];
  for (const m of markers) {
    if (existsSync(join(norm, m))) return true;
  }
  return /\/workspace\/|\/train\b|\/Olympus\b|\/muse-memory-hub\b|\/ai-memory-hub\b|\/olympus-suite\b/i.test(norm);
}

function detectIntent(text = '', cwd = '') {
  if (/个人\s*ip|贴合我|结合我的性格|为我设计|适合我的方向/i.test(text)) {
    return 'personal_tailored_design';
  }
  const cls = classifyVaultByContentAndPath(text, isCodeOrResearchWorkspace(cwd) ? cwd : '', '');
  if (cls === 'personal_inner') return 'personal_emotion_growth';
  if (cls === 'work_research' || isCodeOrResearchWorkspace(cwd)) return 'work_code_research';
  return 'general_chat';
}

try {
  const raw = readFileSync(0, 'utf8').trim();
  const payload = raw ? JSON.parse(raw) : {};
  const eventName = payload.hookEventName || payload.hook_event_name || '';
  const isCodex = Boolean(payload.hook_event_name) || eventName === 'UserPromptSubmit';
  const clientName = isCodex ? 'codex' : 'gemini';
  const convId = payload.conversationId || payload.session_id || '';

  // =========================================================================
  // A. Antigravity `Stop` Hook (< 30 ms fast enqueue + detached `--immediate` worker, zero inline RPCs!)
  // =========================================================================
  if (!isCodex && eventName === 'Stop') {
    const termReason = String(payload.terminationReason || '');
    const isCanceled = /USER_CANCELED/i.test(termReason);
    if (convId && isValidCanonicalUuid(convId) && !payload.continuationActive && !isCanceled) {
      const normCid = convId.trim().toLowerCase();
      const wm = fastReadLatestTokenWatermark(normCid);
      let hit90 = Boolean(wm && wm.fillRatio >= AUTO_HANDOFF_RATIO);
      const fillPct = wm?.fillPct || 90;

      const dbStop = openHubDb();
      try {
        if (!hit90 && (!wm || !wm.checkpointResetDetected)) {
          const tierRow = dbStop
            .prepare(`SELECT value_json FROM hub_state WHERE key = ?`)
            .get(`relay_tier:${normCid}`);
          if (tierRow && Number(tierRow.value_json) >= 90 && (!wm || wm.fillRatio >= 0.65)) {
            hit90 = true;
          }
        }
        if (hit90) {
          enqueueRelayJob(normCid, { fillPct });
          ensurePostTurnIdleWatcher(dbStop, normCid, { immediate: true });
        }
      } finally {
        dbStop.close();
      }
    }
    process.stdout.write('{}\n');
    process.exit(0);
  }

  // Even on inner tool-call PreInvocations (`invocationNum > 0`), if token usage crossed 74% mid-turn,
  // arm the post-turn idle watcher (< 1 ms check) before exiting so single-turn surges never slip by!
  if (!isCodex && eventName === 'PreInvocation' && Number(payload.invocationNum || 0) > 0) {
    if (convId && isValidCanonicalUuid(convId)) {
      const normCid = convId.trim().toLowerCase();
      const wmFast = fastReadLatestTokenWatermark(normCid);
      if (wmFast && wmFast.fillRatio >= WATCHER_ARM_RATIO) {
        const dbQuick = openHubDb();
        try { ensurePostTurnIdleWatcher(dbQuick, normCid, { immediate: false }); } finally { dbQuick.close(); }
      }
    }
    process.stdout.write('{}\n');
    process.exit(0);
  }

  const rawCwd =
    (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) ||
    payload.cwd ||
    '';
  const normCwd = String(rawCwd || '').trim().replace(/\/+$/, '');
  const effectiveCwd = normCwd === HOME ? '' : normCwd;
  const userText = payload.lastUserInput || payload.prompt || '';

  if (!isCodex && eventName === 'SessionStart' && userText) {
    process.stdout.write('{}\n');
    process.exit(0);
  }

  const injectSteps = [];
  let codexAdditionalContext = '';
  const db = openHubDb();

  try {
    // 1. Deduplicated Incremental Vault Memory Injection (Gemini PreInvocation + Codex UserPromptSubmit)
    if (userText || (isCodex && eventName === 'SessionStart')) {
      const intent = detectIntent(userText, effectiveCwd);
      const routed = autoRouteMemories({
        intent,
        topic: userText.slice(0, 160),
        cwd: effectiveCwd,
        session_id: convId,
        client: clientName,
        limitPerVault: 4,
        dedupeMountedAgentsMd: true
      });

      const stateKey = `hook_injected_ids:${routed.session_key}`;
      const row = db.prepare(`SELECT value_json FROM hub_state WHERE key = ?`).get(stateKey);
      let injectedIds = new Set();
      if (row) {
        try { injectedIds = new Set(JSON.parse(row.value_json)); } catch {}
      }

      const allowPersonalInnerByIntent =
        intent === 'personal_emotion_growth' || intent === 'personal_tailored_design';
      const safeUnlockedVaults = (routed.unlocked_vaults || []).filter(
        (v) => v !== 'personal_inner' || allowPersonalInnerByIntent
      );

      const freshLines = [];
      for (const v of safeUnlockedVaults) {
        for (const m of routed.memories?.[v] || []) {
          if (injectedIds.has(m.id)) continue;
          injectedIds.add(m.id);
          const summaryText = String(m.distilled_summary || m.content || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 220);
          if (summaryText) {
            freshLines.push(`- [${v}] ${summaryText}`);
          }
        }
      }

      if (freshLines.length > 0) {
        db.prepare(`
          INSERT INTO hub_state (key, value_json, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
        `).run(stateKey, JSON.stringify([...injectedIds]), new Date().toISOString());

        const msg = `[III · MUSE 增量分舱记忆 (${safeUnlockedVaults.join(' + ')})]\n${freshLines.join('\n')}`;
        if (isCodex) {
          codexAdditionalContext = msg;
        } else {
          injectSteps.push({ systemMessage: { systemMessage: msg } });
        }
      }
    }

    // 2. Watermark Sentinel, Post-Turn Idle Watcher Arming & >=90% Auto-Handoff Jump Banner
    if (!isCodex && convId && isValidCanonicalUuid(convId) && eventName === 'PreInvocation') {
      const normCid = convId.trim().toLowerCase();
      const handoffRow = db
        .prepare(`SELECT value_json FROM hub_state WHERE key = ?`)
        .get(`auto_handoff_child:${normCid}`);

      if (handoffRow) {
        try {
          const info = JSON.parse(handoffRow.value_json);
          // Strictly require `canSafelyDeleteOld === true` (`verifiedComplete`) before displaying `[已接力可删]` banner (closes C07)
          if (info?.childConversationId && info?.canSafelyDeleteOld === true) {
            const jumpNotice = [
              `> **[III · MUSE 已自动新建无损继承会话]** 本旧窗口上下文已满载（\`${info.fillPct}%\`），已自动为你创建并初始化好净空新窗口：**[${info.childTitle}](conversation://${info.childConversationId})**。`,
              `> 100% 原话卷轴、交付产物与缪斯记忆均已通过完整性校验落盘封存——可直接点击切入新窗口继续，本旧会话（已标为 \`[已接力可删]\`）随时删掉也不会丢失任何历史记录。`
            ].join('\n');
            injectSteps.push({
              systemMessage: {
                systemMessage: '',
                metadata: { user_markdown: jumpNotice }
              }
            });
          } else if (info?.childConversationId) {
            const pendingList = Array.isArray(info.pendingAsyncReasons) && info.pendingAsyncReasons.length
              ? `（待完结：\`${info.pendingAsyncReasons.join(', ')}\`）`
              : '';
            const pendingNotice = [
              `> ⚠️ **[III · MUSE 极限水位保底继承会话已就绪]** 本旧窗口上下文已达 \`${info.fillPct}%\` 极限水位，已为你建立继承新窗口：**[${info.childTitle}](conversation://${info.childConversationId})**。`,
              `> 因本窗口仍有未完结后台动作${pendingList}，暂**未**标为 \`[已接力可删]\`，请待后台动作跑完落盘后再删除本旧窗口。`
            ].join('\n');
            injectSteps.push({
              systemMessage: {
                systemMessage: '',
                metadata: { user_markdown: pendingNotice }
              }
            });
          }
        } catch {}
      } else {
        const wm = fastReadLatestTokenWatermark(normCid);
        if (wm && wm.fillRatio >= WATCHER_ARM_RATIO) {
          ensurePostTurnIdleWatcher(db, normCid, { immediate: false });
        }

        if (wm && wm.fillRatio >= 0.55) {
          const tier = wm.fillRatio >= 0.90 ? 90 : wm.fillRatio >= 0.72 ? 72 : 55;
          const wmKey = `relay_tier:${normCid}`;
          const compiledBytesKey = `relay_compiled_bytes:${normCid}`;

          const prevRow = db.prepare(`SELECT value_json FROM hub_state WHERE key = ?`).get(wmKey);
          const prevTier = prevRow ? Number(prevRow.value_json) || 0 : 0;

          let lastCompiledBytes = 0;
          const cbRow = db.prepare(`SELECT value_json FROM hub_state WHERE key = ?`).get(compiledBytesKey);
          if (cbRow?.value_json) {
            lastCompiledBytes = Number(cbRow.value_json) || 0;
          } else {
            const mfRow = db
              .prepare(`SELECT source_bytes FROM relay_manifests WHERE conversation_id = ?`)
              .get(normCid);
            if (mfRow?.source_bytes) {
              lastCompiledBytes = Number(mfRow.source_bytes) || 0;
            }
          }

          const transcriptBytes = Number(wm.transcriptBytes) || 0;
          const crossingHigherTier = tier > prevTier;
          const bytesGrewEnough = transcriptBytes - lastCompiledBytes >= RECOMPILE_MIN_DELTA_BYTES;
          const transcriptRotated = lastCompiledBytes > 0 && transcriptBytes < lastCompiledBytes;

          let relay = null;
          if (crossingHigherTier || bytesGrewEnough || transcriptRotated) {
            relay = compileLosslessRelay(normCid, { includeMarkdown: false });
            db.prepare(`
              INSERT INTO hub_state (key, value_json, updated_at)
              VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
            `).run(compiledBytesKey, String(transcriptBytes), new Date().toISOString());
          }

          const nowIso = new Date().toISOString();
          if (tier === 90 && prevTier < 90) {
            db.prepare(`
              INSERT INTO hub_state (key, value_json, updated_at)
              VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
            `).run(wmKey, '90', nowIso);

            const pureDetail =
              relay?.purePct !== null && relay?.purePct !== undefined
                ? `（纯净有效对话仅占 \`${relay.purePct}%\`）`
                : '';
            const autoNotice = [
              `> **[III · MUSE 90% 自动新建继承已触发]** 当前窗口已达 **\`${wm.fillPct}%\`**${pureDetail}。`,
              `> 本轮回复收尾并通过 4 重完整性核验后将**自动为你新建并启动无损继承新会话**（保留 100% 原话与现存代码状态），再将本窗口标为 \`[已接力可删]\`。`
            ].join('\n');
            injectSteps.push({
              systemMessage: {
                systemMessage: '',
                metadata: { user_markdown: autoNotice }
              }
            });
          } else if (tier === 72 && prevTier < 72) {
            db.prepare(`
              INSERT INTO hub_state (key, value_json, updated_at)
              VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
            `).run(wmKey, '72', nowIso);

            const uiNotice = `> **[III · MUSE 上下文水位哨兵]** 当前窗口已达 **\`${wm.fillPct}%\`**，无损原话接力卷轴已在后台自动同步；达到 **\`90%\`** 时将自动为你新建并继承至净空新会话。`;
            injectSteps.push({
              systemMessage: {
                systemMessage: '',
                metadata: { user_markdown: uiNotice }
              }
            });
          } else if (tier === 55 && prevTier < 55) {
            db.prepare(`
              INSERT INTO hub_state (key, value_json, updated_at)
              VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
            `).run(wmKey, '55', nowIso);
          }
        }
      }
    }
  } finally {
    db.close();
  }

  if (isCodex && codexAdditionalContext) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: eventName || 'UserPromptSubmit',
          additionalContext: codexAdditionalContext
        }
      }) + '\n'
    );
    process.exit(0);
  }

  if (!isCodex && injectSteps.length > 0) {
    process.stdout.write(JSON.stringify({ injectSteps }) + '\n');
    process.exit(0);
  }

  process.stdout.write('{}\n');
} catch {
  process.stdout.write('{}\n');
}

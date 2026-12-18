#!/usr/bin/env node
/**
 * III · MUSE — One-Shot Post-Turn Idle Auto-Relay Lease Worker (`auto-relay-watcher.mjs`)
 * Launched detached by `PreInvocation` (>= 74%) or immediately by `Stop` hook (`--immediate` at >= 90%).
 * Verifies `RUN_STATE_IDLE`, re-measures live token watermark (with M05 multi-window lookback & CHECKPOINT reset guard),
 * and delegates lock acquisition, lease waiting/takeover on expiry, 4-gate verification, and `[已接力可删]` tagging
 * entirely to `enqueueRelayJob` + `processRelayJob` (0 resident RAM once finished).
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openHubDb, redactSecrets } from './db.mjs';
import { isValidCanonicalUuid } from './auth-policy.mjs';
import {
  discoverAntigravityLanguageServerCandidates,
  EMERGENCY_HANDOFF_CEILING_RATIO,
  enqueueRelayJob,
  fastReadLatestTokenWatermark,
  inspectConversationQuiescence,
  processRelayJob
} from './relay-engine.mjs';
import { syncGeminiConversationsIncremental } from './muse-catalog.mjs';

const AUTO_HANDOFF_RATIO = 0.90;
const POLL_INTERVAL_MS = 1500;
const IMMEDIATE_RETRY_MS = 300;
const QUIESCENT_CONFIRM_SETTLE_MS = 650;
const MAX_POLLS = 400; // up to ~10 minutes for normal turns
const ASYNC_WAIT_MAX_POLLS = 1200; // up to ~30 minutes while actively waiting on background tasks/subagents

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseWatcherPid(rawVal = '') {
  if (!rawVal) return { pid: 0, immediate: false };
  const n = Number(rawVal);
  if (Number.isInteger(n) && n > 0) return { pid: n, immediate: false };
  try {
    const obj = JSON.parse(rawVal);
    return { pid: Number(obj?.pid) || 0, immediate: Boolean(obj?.immediate) };
  } catch {
    return { pid: 0, immediate: false };
  }
}

export function tryClaimHandoffLock(convId) {
  if (!isValidCanonicalUuid(convId)) return false;
  const res = enqueueRelayJob(convId);
  return res.status !== 'completed';
}

export function finalizeHandoffRecord() {
  // Handled atomically inside `processRelayJob` Gate 4 (`BEGIN IMMEDIATE`).
}

async function fetchConversationState(candidates, convId) {
  for (const ls of candidates) {
    try {
      const resp = await fetch(`${ls.baseUrl}/GetConversation`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': ls.csrfToken
        },
        body: JSON.stringify({ conversationId: convId }),
        signal: AbortSignal.timeout(3500)
      });
      if (resp.ok) {
        return await resp.json();
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

function registerSelfWatcherPidAtomic(cid, immediate) {
  const db = openHubDb();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const job = db
        .prepare(`SELECT status FROM relay_jobs WHERE source_cid = ?`)
        .get(cid);
      if (job?.status === 'completed') {
        db.exec('COMMIT');
        return false;
      }

      const doneRow = db
        .prepare(`SELECT value_json FROM hub_state WHERE key = ?`)
        .get(`auto_handoff_child:${cid}`);
      if (doneRow?.value_json) {
        try {
          const info = JSON.parse(doneRow.value_json);
          if (info?.childConversationId && info?.canSafelyDeleteOld === true) {
            db.exec('COMMIT');
            return false;
          }
        } catch {}
      }

      const pidRow = db
        .prepare(`SELECT value_json FROM hub_state WHERE key = ?`)
        .get(`auto_watcher_pid:${cid}`);
      if (pidRow?.value_json) {
        const existing = parseWatcherPid(pidRow.value_json);
        if (existing.pid > 0 && existing.pid !== process.pid) {
          let alive = false;
          try {
            process.kill(existing.pid, 0);
            alive = true;
          } catch {
            alive = false;
          }
          if (alive && !immediate) {
            db.exec('COMMIT');
            return false;
          }
        }
      }

      db.prepare(`
        INSERT INTO hub_state (key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
      `).run(
        `auto_watcher_pid:${cid}`,
        JSON.stringify({ pid: process.pid, immediate: Boolean(immediate), ts: nowMs }),
        nowIso
      );

      db.exec('COMMIT');
      return true;
    } catch {
      try { db.exec('ROLLBACK'); } catch {}
      return true;
    }
  } finally {
    db.close();
  }
}

function unregisterSelfWatcherPidAtomic(cid) {
  const db = openHubDb();
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const pidRow = db
        .prepare(`SELECT value_json FROM hub_state WHERE key = ?`)
        .get(`auto_watcher_pid:${cid}`);
      if (pidRow?.value_json) {
        const existing = parseWatcherPid(pidRow.value_json);
        if (existing.pid === process.pid) {
          db.prepare(`DELETE FROM hub_state WHERE key = ?`).run(`auto_watcher_pid:${cid}`);
        }
      }
      db.exec('COMMIT');
    } catch {
      try { db.exec('ROLLBACK'); } catch {}
    }
  } finally {
    db.close();
  }
}

async function main() {
  const rawCid = String(process.argv[2] || '').trim();
  const forceSpawn = process.argv.includes('--force');
  const immediate = process.argv.includes('--immediate');
  if (!isValidCanonicalUuid(rawCid)) {
    return;
  }
  const cid = rawCid.toLowerCase();

  if (!registerSelfWatcherPidAtomic(cid, immediate) && !forceSpawn) {
    return;
  }

  let sawAsyncOrRunningWork = false;
  let settledIdleConfirmations = 0;

  try {
    for (let i = 0; i < (sawAsyncOrRunningWork ? ASYNC_WAIT_MAX_POLLS : MAX_POLLS); i++) {
      if (!(immediate && i === 0)) {
        const delay =
          immediate && !sawAsyncOrRunningWork && i <= 3 ? IMMEDIATE_RETRY_MS : POLL_INTERVAL_MS;
        await sleep(delay);
      }

      const candidates = discoverAntigravityLanguageServerCandidates();
      if (!candidates.length) continue;

      let conv;
      try {
        conv = await fetchConversationState(candidates, cid);
      } catch {
        continue;
      }
      if (!conv) continue;

      // Never auto-spawn for subagents
      if (!forceSpawn && conv.metadata?.parentConversationId) {
        break;
      }

      const runState = String(conv.state?.runState || '');
      if (!runState || runState === 'RUN_STATE_RUNNING') {
        sawAsyncOrRunningWork = true;
        settledIdleConfirmations = 0;
        continue;
      }

      if (runState === 'RUN_STATE_IDLE') {
        // Brief flush window so transcript_full.jsonl finishes writing final planner tokens
        await sleep(immediate && !sawAsyncOrRunningWork ? 150 : 350);
        const wm = fastReadLatestTokenWatermark(cid);

        // True Quiescent Idle check: never preemptively spawn while background tasks, running subagents,
        // or queued high-priority wakeup messages are still active (unless >= 99% emergency ceiling).
        if (!forceSpawn) {
          const quiescence = await inspectConversationQuiescence(cid, { lsCandidates: candidates });
          const hitEmergencyCeiling = Boolean(
            wm && Number(wm.fillRatio) >= EMERGENCY_HANDOFF_CEILING_RATIO
          );
          if (!quiescence.quiescent && !hitEmergencyCeiling) {
            sawAsyncOrRunningWork = true;
            settledIdleConfirmations = 0;
            continue;
          }
          if (quiescence.quiescent && sawAsyncOrRunningWork) {
            settledIdleConfirmations += 1;
            if (settledIdleConfirmations < 2) {
              await sleep(QUIESCENT_CONFIRM_SETTLE_MS);
              continue;
            }
          }
        }

        let hit90 = Boolean(wm && wm.fillRatio >= AUTO_HANDOFF_RATIO);
        let hasPendingOrLeasedJob = false;

        try {
          const dbCheck = openHubDb();
          try {
            const jobRow = dbCheck
              .prepare(`SELECT status FROM relay_jobs WHERE source_cid = ?`)
              .get(cid);
            if (jobRow?.status === 'completed') {
              break;
            }
            if (jobRow?.status === 'pending' || jobRow?.status === 'leased') {
              hasPendingOrLeasedJob = true;
            }
            if (!hit90 && !forceSpawn && (!wm || !wm.checkpointResetDetected)) {
              const tierRow = dbCheck
                .prepare(`SELECT value_json FROM hub_state WHERE key = ?`)
                .get(`relay_tier:${cid}`);
              if (tierRow && Number(tierRow.value_json) >= 90 && (!wm || wm.fillRatio >= 0.65)) {
                hit90 = true;
              }
            }
          } finally {
            dbCheck.close();
          }
        } catch {}

        const shouldExecuteJob =
          forceSpawn ||
          hit90 ||
          (hasPendingOrLeasedJob && (!wm || !wm.checkpointResetDetected || wm.fillRatio >= 0.65));

        if (shouldExecuteJob) {
          enqueueRelayJob(cid, { fillPct: wm?.fillPct || 90 });
          try {
            const dbSync = openHubDb();
            try {
              syncGeminiConversationsIncremental(dbSync, true);
            } finally {
              dbSync.close();
            }
          } catch {}

          try {
            const jobOutcome = await processRelayJob(cid, {
              forceManual: forceSpawn,
              isBackgroundWorker: true
            });
            if (jobOutcome?.deferred && !forceSpawn) {
              sawAsyncOrRunningWork = true;
              settledIdleConfirmations = 0;
              continue;
            }
          } catch (err) {
            try {
              const dbErr = openHubDb();
              try {
                dbErr.prepare(`
                  INSERT INTO hub_state (key, value_json, updated_at)
                  VALUES ('last_auto_relay_error', ?, ?)
                  ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
                `).run(
                  JSON.stringify({
                    source: immediate ? 'Watcher(--immediate)' : 'Watcher',
                    cid,
                    error: redactSecrets(String(err?.message || err)).slice(0, 400)
                  }),
                  new Date().toISOString()
                );
              } finally {
                dbErr.close();
              }
            } catch {}
          }
        }
        break;
      }

      if (runState === 'RUN_STATE_CANCELLING') {
        break;
      }
    }
  } finally {
    try {
      unregisterSelfWatcherPidAtomic(cid);
    } catch {}
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {}).finally(() => process.exit(0));
}

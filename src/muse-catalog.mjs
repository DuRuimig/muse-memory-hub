import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StringDecoder } from 'node:string_decoder';
import {
  classifyVaultByContentAndPath,
  openHubDb,
  redactSecrets,
  resolveActiveDbPath
} from './db.mjs';
import {
  createNotFoundOrLockedError,
  isConversationOrAncestorPrivate,
  isMemoryRowPrivate,
  isSessionRowPrivate,
  isValidCanonicalUuid,
  resolveContainedPath
} from './auth-policy.mjs';
import {
  BRAIN_ROOT,
  compileLosslessRelay,
  RELAYS_DIR,
  RESEARCH_HANDOFF_VERBATIM_CLAUSE,
  SUMMARIES_DB_PATH,
  streamJsonlFileSync,
  stripRelayTitleDecorations
} from './relay-engine.mjs';
import { getActiveSessionContext } from './router-core.mjs';
import { getMergedScopeSet } from './muse-config.mjs';

function getBrainRoot() {
  return process.env.MUSE_BRAIN_ROOT || BRAIN_ROOT;
}
function getSummariesDbPath() {
  return process.env.MUSE_SUMMARIES_DB_PATH || SUMMARIES_DB_PATH;
}
function getRelaysDir() {
  return process.env.MUSE_RELAYS_DIR || RELAYS_DIR;
}

const BIG_TRANSCRIPT_THRESHOLD_BYTES = Math.floor(1.5 * 1024 * 1024);
const BIG_LOG_HEAD_SAMPLE_BYTES = 96 * 1024;
const BIG_LOG_TAIL_SAMPLE_BYTES = 160 * 1024;

const WING_META = {
  core: { en: 'Core', upper: 'CORE', zh: '核心圣龛' },
  academy: { en: 'Academy', upper: 'ACADEMY', zh: '学术科研' },
  atelier: { en: 'Atelier', upper: 'ATELIER', zh: '工程造物' },
  sanctuary: { en: 'Sanctuary', upper: 'SANCTUARY', zh: '私密心绪' }
};

const PLATFORM_LABELS = {
  gemini: 'Gemini',
  codex: 'Codex',
  zcode: 'ZCode',
  claude: 'Claude',
  obsidian: 'Obsidian',
  hub: 'Muse',
  muse: 'Muse'
};

// Bounded tiny cursor state to stay strictly under --max-old-space-size=48
let lastBrainSyncAtMs = 0;
let lastCompletedSyncFingerprint = '';
let asyncSyncInFlight = false;

function loadPrunedBlacklist(db) {
  const row = db.prepare(`SELECT value_json FROM hub_state WHERE key = 'pruned_memory_blacklist_v1'`).get();
  if (!row) return { sessions: new Set(), memoryItems: new Set() };
  try {
    const parsed = JSON.parse(row.value_json);
    return {
      sessions: new Set(parsed.sessions || []),
      memoryItems: new Set(parsed.memory_items || [])
    };
  } catch {
    return { sessions: new Set(), memoryItems: new Set() };
  }
}

function isLowValueThrowawaySession(summary, userPrompts = [], title = '') {
  const stepCount = Number(summary?.stepCount) || 0;
  const totalUserChars = userPrompts.reduce((acc, p) => acc + p.length, 0);
  if (stepCount < 10 && userPrompts.length < 2 && totalUserChars < 80) return true;
  if (/^Gemini 会话\s+[0-9a-f]{6,}/i.test(title)) return true;
  const first = (userPrompts[0] || title || '').trim();
  if (/^我们从上一(窗口|轮)/.test(first) && userPrompts.length <= 2) return true;
  if (/^(你现在是|You are a subagent)/i.test(first) && userPrompts.length <= 2) return true;
  if (/^(你好|1|2|3|继续|暂停|你是(什么|哪个)模型|做题|做作业|解题)/.test(first) && stepCount < 18) {
    return true;
  }
  return false;
}

function buildCleanDistilledSummary(rawText = '', fallback = '') {
  const src = String(rawText || fallback || '').trim();
  if (!src) return '';
  return src
    .split(/\r?\n\s*\r?\n/)
    .map((para) =>
      para
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !/^-\s*(证据|范围|置信度|确认|例外)[:：]/.test(line))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter(Boolean)
    .join('\n\n');
}

function toSummaryPreview(summaryText = '', maxChars = 116) {
  const single = String(summaryText || '')
    .replace(/\s+/g, ' ')
    .replace(/^[-*•\d.)、\s]+/, '')
    .trim();
  if (!single) return '';
  return single.length > maxChars ? `${single.slice(0, maxChars - 1)}…` : single;
}

function stripPromptWrapper(raw = '') {
  // M12: Redact secrets on full raw text BEFORE stripping wrappers or slicing
  let t = redactSecrets(String(raw || ''));
  const reqMatch = t.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (reqMatch) {
    t = reqMatch[1];
  }
  t = t
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, ' ')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>\r?\n?/gi, ' ')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>\r?\n?/gi, ' ')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>\r?\n?/gi, ' ')
    .replace(/<permissions[\s\S]*?<\/permissions>/gi, ' ')
    .replace(/<collaboration_mode>[\s\S]*?<\/collaboration_mode>/gi, ' ')
    .replace(/<\/?[a-z_][a-z0-9_-]*>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return redactSecrets(t);
}

function parseWorkspaceCwd(workspaceUris = '') {
  if (!workspaceUris) return '';
  try {
    const arr = JSON.parse(workspaceUris);
    if (Array.isArray(arr) && arr.length > 0) {
      return decodeURIComponent(String(arr[0]).replace(/^file:\/\//, ''));
    }
  } catch {
    const m = String(workspaceUris).match(/file:\/\/([^",\]]+)/);
    if (m) {
      try { return decodeURIComponent(m[1]); } catch { return m[1]; }
    }
  }
  return '';
}

function normalizeIsoTime(raw = '', fallbackIso = '') {
  if (!raw) return fallbackIso || new Date().toISOString();
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return s;
  // Convert SQLite "2026-12-08 15:20:03.961967+00:00" to ISO
  const parsed = Date.parse(s.replace(' ', 'T'));
  if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  return fallbackIso || new Date().toISOString();
}

function formatDotDate(iso = '') {
  if (!iso) return '2026.12.08';
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}.${m[2]}.${m[3]}`;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '2026.12.08';
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${y}.${mo}.${da}`;
}

function pickMeaningfulTitle(summaryTitle = '', userPrompts = [], cid = '') {
  const cleanSummary = stripPromptWrapper(summaryTitle);
  const isTrivialSummary =
    !cleanSummary ||
    cleanSummary.length <= 2 ||
    /^\d+$/.test(cleanSummary) ||
    cleanSummary.startsWith('/Users/');

  if (!isTrivialSummary) {
    return cleanSummary.slice(0, 72);
  }

  for (const p of userPrompts) {
    const cleaned = stripPromptWrapper(p);
    if (cleaned && cleaned.length > 3 && !/^\d+$/.test(cleaned)) {
      const firstLine = cleaned.split(/[。！？\n]/)[0].trim() || cleaned;
      return firstLine.slice(0, 66);
    }
  }

  if (cleanSummary && !cleanSummary.startsWith('/Users/')) {
    return `对话记录 ${cleanSummary} · ${cid.slice(0, 6)}`;
  }
  return `Gemini 会话 ${cid.slice(0, 8)}`;
}

function readRawDirectParentCid(db, normCid) {
  try {
    const row = db.prepare(`SELECT value_json FROM hub_state WHERE key = ?`).get(`relay_parent:${normCid}`);
    if (row?.value_json) {
      let parsed = '';
      try {
        const val = JSON.parse(row.value_json);
        if (typeof val === 'string') parsed = val.trim().toLowerCase();
      } catch {
        parsed = String(row.value_json).replace(/^"|"$/g, '').trim().toLowerCase();
      }
      if (isValidCanonicalUuid(parsed) && parsed !== normCid) {
        return parsed;
      }
    }
  } catch {}

  try {
    const mRow = db
      .prepare(`SELECT parent_cid FROM relay_manifests WHERE conversation_id = ?`)
      .get(normCid);
    if (mRow?.parent_cid) {
      const parsed = String(mRow.parent_cid).trim().toLowerCase();
      if (isValidCanonicalUuid(parsed) && parsed !== normCid) {
        return parsed;
      }
    }
  } catch {}

  return '';
}

/**
 * C08: ONLY trust persisted DB lineage edges (`hub_state('relay_parent:' + cid)` or `relay_manifests.parent_cid`),
 * and refuse cycle-closing edges (`A <-> B` or `A -> B -> C -> A`) so neither session nor marginalia is ever lost.
 * Never infer lineage from regex matching on `firstPrompt`, so casual user references NEVER trigger parent folding!
 */
export function detectContinuationParentCid(db, cid) {
  const normCid = String(cid || '').trim().toLowerCase();
  if (!isValidCanonicalUuid(normCid)) return '';

  const directParent = readRawDirectParentCid(db, normCid);
  if (!directParent) return '';

  const visited = new Set([normCid]);
  let cur = directParent;
  while (cur && visited.size < 128) {
    if (cur === normCid) {
      // Cycle involving normCid detected: refuse this cycle edge
      return '';
    }
    if (visited.has(cur)) {
      break;
    }
    visited.add(cur);
    cur = readRawDirectParentCid(db, cur);
  }

  return directParent;
}

function resolveTransitiveActiveSessionId(db, startSessionId) {
  let cur = String(startSessionId || '').trim();
  const seen = new Set();
  while (cur && !seen.has(cur) && seen.size < 64) {
    seen.add(cur);
    const row = db.prepare(`SELECT id, merged_into FROM sessions WHERE id = ?`).get(cur);
    if (!row) return '';
    if (!row.merged_into) return row.id;
    cur = String(row.merged_into).trim();
  }
  return '';
}

function mergeDualMarginalia(parentMarginalia = '', childMarginalia = '') {
  const pMarg = redactSecrets(String(parentMarginalia || '').trim());
  const cMarg = redactSecrets(String(childMarginalia || '').trim());
  if (pMarg && cMarg) {
    if (cMarg.includes(pMarg)) return cMarg;
    if (pMarg.includes(cMarg)) return pMarg;
    if (pMarg.startsWith('[前序批注]\n')) {
      return `${pMarg}\n\n[续篇批注]\n${cMarg}`;
    }
    return `[前序批注]\n${pMarg}\n\n[续篇批注]\n${cMarg}`;
  }
  return cMarg || pMarg || '';
}

/**
 * C08 / C10 / M08: Non-destructive transactional continuation parent folding.
 * MUST execute inside an active `BEGIN IMMEDIATE ... COMMIT` transaction:
 * 1. Computes monotonic privacy across parent & child (`sessions` + `capsule_notes`).
 * 2. Preserves BOTH parent and child handwritten marginalia (`[前序批注] ... [续篇批注] ...`).
 * 3. Writes child `sessions` & `capsule_notes` FIRST and verifies child row exists.
 * 4. Marks parent `sessions.merged_into = childSessionId` SECOND (archiving parent note into `hub_state`
 *    under `archived_note:sess:<parentSessionId>` instead of destructive raw deletion; `trg_sessions_au`
 *    automatically removes archived parent from `sessions_fts`).
 */
function absorbContinuationParentSession(
  db,
  parentCid,
  childCid,
  childFields,
  { logPath = '', existingChildRow = null, forceOverwriteSummary = false } = {}
) {
  const parentSessionId = `gemini:${parentCid}`;
  const childSessionId = `gemini:${childCid}`;
  const nowIso = new Date().toISOString();

  const parentRow = parentCid
    ? db
        .prepare(
          `SELECT id, vault_tag, title, cwd, message_count, user_snippet, searchable_body,
                  started_at, updated_at, distilled_summary, key_takeaways_json, truth_files_json,
                  privacy_lock, parent_session_id, merged_into
           FROM sessions WHERE id = ?`
        )
        .get(parentSessionId)
    : null;

  const pNote = parentCid
    ? db
        .prepare(`SELECT wing_override, is_starred, marginalia, updated_at FROM capsule_notes WHERE item_key = ?`)
        .get(`sess:${parentSessionId}`)
    : null;
  const cNote = db
    .prepare(`SELECT wing_override, is_starred, marginalia, updated_at FROM capsule_notes WHERE item_key = ?`)
    .get(`sess:${childSessionId}`);

  const pWing = String(pNote?.wing_override || '').trim().toLowerCase();
  const cWing = String(cNote?.wing_override || '').trim().toLowerCase();

  let mergedPrivacyLock = Math.max(
    Number(parentRow?.privacy_lock) || 0,
    Number(existingChildRow?.privacy_lock) || 0,
    Number(childFields.privacyLock) || 0,
    parentRow?.vault_tag === 'personal_inner' ? 1 : 0,
    existingChildRow?.vault_tag === 'personal_inner' ? 1 : 0,
    childFields.vaultTag === 'personal_inner' ? 1 : 0,
    pWing === 'sanctuary' ? 1 : 0,
    cWing === 'sanctuary' ? 1 : 0
  );
  let mergedVault = childFields.vaultTag;
  if (mergedPrivacyLock === 1 || pWing === 'sanctuary' || cWing === 'sanctuary') {
    mergedVault = 'personal_inner';
    mergedPrivacyLock = 1;
  }

  const shouldFoldUnmergedParent = Boolean(
    parentRow && parentRow.id !== childSessionId && parentRow.merged_into === ''
  );

  let nextTitle = redactSecrets(childFields.title);
  let nextCwd = childFields.cwd || '';
  let nextMsgCount = Number(childFields.msgCount) || 1;
  let nextStarted = childFields.finalStarted;
  let nextUpdated = childFields.finalUpdated;
  let nextSummary = redactSecrets(childFields.autoSummary);
  let nextTakeaways = redactSecrets(childFields.autoTakeaways || '[]');
  let nextSnippet = redactSecrets(childFields.snippet);
  let nextSearchable = redactSecrets(childFields.searchableBody).slice(0, 5600);
  const nextParentSessionId = parentRow ? parentSessionId : (existingChildRow?.parent_session_id || '');

  if (shouldFoldUnmergedParent) {
    const baseTitle = stripRelayTitleDecorations(parentRow.title || nextTitle || '').baseTitle;
    nextTitle = redactSecrets(baseTitle || nextTitle);
    if (parentRow.started_at && parentRow.started_at < nextStarted) {
      nextStarted = parentRow.started_at;
    }
    nextMsgCount = (Number(parentRow.message_count) || 0) + nextMsgCount;
    nextCwd = nextCwd || parentRow.cwd || '';

    const parentSum = redactSecrets(String(parentRow.distilled_summary || '').trim());
    const childSum = redactSecrets(String(nextSummary || '').trim());
    if (parentSum && (!childSum || !parentSum.includes(childSum.slice(0, 28)))) {
      const parentLead = parentSum.split(/\n\s*\n/)[0].slice(0, 260);
      nextSummary = childSum ? `${parentLead}\n\n${childSum.slice(0, 280)}` : parentSum;
    } else if (parentSum && !childSum) {
      nextSummary = parentSum;
    }
    nextSnippet = redactSecrets(toSummaryPreview(nextSummary, 180));
    nextSearchable = redactSecrets(`${nextSearchable} | ${parentRow.searchable_body || ''}`).slice(0, 5600);
    forceOverwriteSummary = true;
  }

  // 1. Write CHILD FIRST
  if (forceOverwriteSummary) {
    db.prepare(`
      INSERT INTO sessions (
        id, platform, vault_tag, title, cwd, message_count,
        user_snippet, searchable_body, source_path, started_at, updated_at,
        distilled_summary, key_takeaways_json, privacy_lock, parent_session_id, merged_into
      ) VALUES (?, 'gemini', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')
      ON CONFLICT(id) DO UPDATE SET
        vault_tag = CASE
          WHEN sessions.privacy_lock = 1 OR sessions.vault_tag = 'personal_inner' OR excluded.privacy_lock = 1 OR excluded.vault_tag = 'personal_inner'
          THEN 'personal_inner'
          ELSE excluded.vault_tag
        END,
        title = excluded.title,
        cwd = CASE WHEN excluded.cwd != '' THEN excluded.cwd ELSE sessions.cwd END,
        message_count = excluded.message_count,
        user_snippet = excluded.user_snippet,
        searchable_body = excluded.searchable_body,
        source_path = CASE WHEN excluded.source_path != '' THEN excluded.source_path ELSE sessions.source_path END,
        started_at = CASE WHEN sessions.started_at != '' AND sessions.started_at < excluded.started_at THEN sessions.started_at ELSE excluded.started_at END,
        updated_at = excluded.updated_at,
        distilled_summary = excluded.distilled_summary,
        key_takeaways_json = CASE WHEN sessions.key_takeaways_json != '[]' AND sessions.key_takeaways_json != '' THEN sessions.key_takeaways_json ELSE excluded.key_takeaways_json END,
        privacy_lock = MAX(sessions.privacy_lock, excluded.privacy_lock),
        parent_session_id = CASE WHEN excluded.parent_session_id != '' THEN excluded.parent_session_id ELSE sessions.parent_session_id END
    `).run(
      childSessionId,
      mergedVault,
      nextTitle,
      nextCwd,
      nextMsgCount,
      nextSnippet,
      nextSearchable,
      logPath || existingChildRow?.source_path || join(getBrainRoot(), childCid),
      nextStarted,
      nextUpdated,
      nextSummary,
      nextTakeaways,
      mergedPrivacyLock,
      nextParentSessionId
    );
  } else {
    db.prepare(`
      INSERT INTO sessions (
        id, platform, vault_tag, title, cwd, message_count,
        user_snippet, searchable_body, source_path, started_at, updated_at,
        distilled_summary, key_takeaways_json, privacy_lock, parent_session_id, merged_into
      ) VALUES (?, 'gemini', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')
      ON CONFLICT(id) DO UPDATE SET
        vault_tag = CASE
          WHEN sessions.privacy_lock = 1 OR sessions.vault_tag = 'personal_inner' OR excluded.privacy_lock = 1 OR excluded.vault_tag = 'personal_inner'
          THEN 'personal_inner'
          WHEN sessions.distilled_summary != '' THEN sessions.vault_tag
          ELSE excluded.vault_tag
        END,
        title = CASE WHEN sessions.distilled_summary != '' THEN sessions.title ELSE excluded.title END,
        cwd = CASE WHEN excluded.cwd != '' THEN excluded.cwd ELSE sessions.cwd END,
        message_count = excluded.message_count,
        user_snippet = CASE WHEN sessions.distilled_summary != '' THEN sessions.user_snippet ELSE excluded.user_snippet END,
        searchable_body = excluded.searchable_body,
        source_path = CASE WHEN excluded.source_path != '' THEN excluded.source_path ELSE sessions.source_path END,
        started_at = CASE WHEN sessions.started_at != '' AND sessions.started_at < excluded.started_at THEN sessions.started_at ELSE excluded.started_at END,
        updated_at = excluded.updated_at,
        distilled_summary = CASE WHEN sessions.distilled_summary != '' THEN sessions.distilled_summary ELSE excluded.distilled_summary END,
        key_takeaways_json = CASE WHEN sessions.key_takeaways_json != '[]' AND sessions.key_takeaways_json != '' THEN sessions.key_takeaways_json ELSE excluded.key_takeaways_json END,
        privacy_lock = MAX(sessions.privacy_lock, excluded.privacy_lock),
        parent_session_id = CASE WHEN excluded.parent_session_id != '' THEN excluded.parent_session_id ELSE sessions.parent_session_id END
    `).run(
      childSessionId,
      mergedVault,
      nextTitle,
      nextCwd,
      nextMsgCount,
      nextSnippet,
      nextSearchable,
      logPath || existingChildRow?.source_path || join(getBrainRoot(), childCid),
      nextStarted,
      nextUpdated,
      nextSummary,
      nextTakeaways,
      mergedPrivacyLock,
      nextParentSessionId
    );
  }

  if (shouldFoldUnmergedParent) {
    const mergedMarginalia = mergeDualMarginalia(pNote?.marginalia || '', cNote?.marginalia || '');
    const mergedStarred = Math.max(Number(pNote?.is_starred) || 0, Number(cNote?.is_starred) || 0);
    const mergedWingOverride =
      pWing === 'sanctuary' || cWing === 'sanctuary'
        ? 'sanctuary'
        : (cNote?.wing_override || pNote?.wing_override || '');

    if (pNote || cNote || mergedWingOverride || mergedStarred || mergedMarginalia) {
      db.prepare(`
        INSERT INTO capsule_notes (item_key, wing_override, is_starred, marginalia, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(item_key) DO UPDATE SET
          wing_override = excluded.wing_override,
          is_starred = excluded.is_starred,
          marginalia = excluded.marginalia,
          updated_at = excluded.updated_at
      `).run(
        `sess:${childSessionId}`,
        mergedWingOverride,
        mergedStarred,
        mergedMarginalia.slice(0, 24000),
        nowIso
      );
    }

    // Verify child row exists BEFORE archiving parent
    const verifyChild = db
      .prepare(`SELECT id FROM sessions WHERE id = ? AND merged_into = ''`)
      .get(childSessionId);
    if (!verifyChild) {
      throw new Error(`延续会话折叠校验失败：子会话未写入 (${childSessionId})`);
    }

    // 2. Archive PARENT SECOND (keep recoverable backup note + set sessions.merged_into; trg_sessions_au cleans sessions_fts)
    if (pNote) {
      db.prepare(`
        INSERT INTO hub_state (key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
      `).run(
        `archived_note:sess:${parentSessionId}`,
        JSON.stringify({
          item_key: `sess:${parentSessionId}`,
          wing_override: pNote.wing_override || '',
          is_starred: Number(pNote.is_starred) || 0,
          marginalia: redactSecrets(pNote.marginalia || ''),
          merged_into: childSessionId,
          archived_at: nowIso
        }),
        nowIso
      );
    }

    db.prepare(`
      UPDATE sessions
      SET merged_into = ?,
          privacy_lock = MAX(privacy_lock, ?),
          vault_tag = CASE WHEN ? = 1 THEN 'personal_inner' ELSE vault_tag END,
          updated_at = ?
      WHERE id = ?
    `).run(childSessionId, mergedPrivacyLock, mergedPrivacyLock, nowIso, parentSessionId);
  } else if (mergedPrivacyLock === 1 && cNote?.wing_override && cWing !== 'sanctuary') {
    db.prepare(`UPDATE capsule_notes SET wing_override = 'sanctuary', updated_at = ? WHERE item_key = ?`).run(
      nowIso,
      `sess:${childSessionId}`
    );
  }
}

function extractCatalogTranscriptSignal(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const createdAt = obj.created_at || obj.timestamp || obj.step?.metadata?.createdAt || '';
  const t = String(obj.type || obj.step?.type || '').toUpperCase();
  const src = String(obj.source || obj.role || '').toLowerCase();
  const ui = obj.step?.userInput ?? obj.userInput ?? null;

  if (
    Boolean(ui && typeof ui === 'object') ||
    t === 'USER_INPUT' ||
    t === 'CORTEX_STEP_TYPE_USER_INPUT' ||
    (src === 'user' && t !== 'SYSTEM_MESSAGE')
  ) {
    let rawStr = '';
    if (ui && typeof ui === 'object') {
      if (typeof ui.userResponse === 'string') rawStr = ui.userResponse;
      else if (typeof ui.text === 'string') rawStr = ui.text;
      else if (Array.isArray(ui.items)) {
        rawStr = ui.items
          .map((it) =>
            typeof it === 'string'
              ? it
              : it?.text || it?.userResponse || it?.content || it?.item?.text || ''
          )
          .join('\n');
      } else if (ui.content !== undefined) {
        rawStr = typeof ui.content === 'string' ? ui.content : JSON.stringify(ui.content || '');
      }
    } else if (typeof obj.content === 'string') {
      rawStr = obj.content;
    } else if (typeof obj.userResponse === 'string') {
      rawStr = obj.userResponse;
    } else if (typeof obj.text === 'string') {
      rawStr = obj.text;
    } else if (obj.content !== undefined) {
      rawStr = JSON.stringify(obj.content || '');
    }
    return { kind: 'user', rawText: rawStr, createdAt };
  }

  const pr = obj.step?.plannerResponse ?? obj.plannerResponse ?? null;
  if (
    Boolean(pr && typeof pr === 'object') ||
    t === 'MODEL_RESPONSE' ||
    t === 'ASSISTANT_RESPONSE' ||
    t === 'PLANNER_RESPONSE' ||
    t === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' ||
    src === 'model' ||
    src === 'assistant'
  ) {
    const rawReply =
      (typeof pr?.modifiedResponse === 'string' && pr.modifiedResponse) ||
      (typeof pr?.response === 'string' && pr.response) ||
      (typeof pr?.text === 'string' && pr.text) ||
      (typeof obj.modifiedResponse === 'string' && obj.modifiedResponse) ||
      (typeof obj.content === 'string' && obj.content) ||
      (typeof obj.response === 'string' && obj.response) ||
      (typeof obj.text === 'string' && obj.text) ||
      '';
    return { kind: 'assistant', rawText: rawReply, createdAt };
  }

  return createdAt ? { kind: 'meta', rawText: '', createdAt } : null;
}

/**
 * M10: Bounded UTF-8 byte-range JSONL reader using `openSync`/`readSync` + `StringDecoder`.
 * Never parses multi-MB logs synchronously on the Bus thread; extracts complete JSON lines from `[startOffset, endOffset)`.
 */
function parseJsonlByteWindowSync(fd, startOffset, byteLength, { alignStartLine = false, trimIncompleteEnd = false } = {}) {
  if (byteLength <= 0) return [];
  const buf = Buffer.allocUnsafe(byteLength);
  const nRead = readSync(fd, buf, 0, byteLength, startOffset);
  if (nRead <= 0) return [];

  let slice = buf.subarray(0, nRead);
  if (alignStartLine && startOffset > 0) {
    const firstNl = slice.indexOf(0x0a);
    if (firstNl === -1) return [];
    slice = slice.subarray(firstNl + 1);
  }

  const dec = new StringDecoder('utf8');
  let text = dec.write(slice);
  if (!trimIncompleteEnd) {
    text += dec.end();
  } else {
    const lastNl = text.lastIndexOf('\n');
    if (lastNl !== -1) {
      text = text.slice(0, lastNl);
    }
  }

  const out = [];
  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // ignore partial/corrupt boundary line in bounded sample
    }
  }
  return out;
}

/**
 * M10: Head (96 KiB) + Tail (160 KiB) bounded sampler for transcripts > 1.5 MiB (< 3 ms).
 */
function sampleLargeTranscriptHeadTailSync(
  filePath,
  fileSize,
  onObject,
  { headBytes = BIG_LOG_HEAD_SAMPLE_BYTES, tailBytes = BIG_LOG_TAIL_SAMPLE_BYTES } = {}
) {
  if (!existsSync(filePath) || fileSize <= 0) return;
  const fd = openSync(filePath, 'r');
  try {
    const hLen = Math.min(headBytes, fileSize);
    const headObjs = parseJsonlByteWindowSync(fd, 0, hLen, {
      alignStartLine: false,
      trimIncompleteEnd: hLen < fileSize
    });
    for (const obj of headObjs) onObject(obj);

    const tailStart = Math.max(hLen, fileSize - tailBytes);
    if (tailStart < fileSize) {
      const tLen = fileSize - tailStart;
      const tailObjs = parseJsonlByteWindowSync(fd, tailStart, tLen, {
        alignStartLine: tailStart > 0,
        trimIncompleteEnd: false
      });
      for (const obj of tailObjs) onObject(obj);
    }
  } finally {
    closeSync(fd);
  }
}

function extractAppendedPrivacySampleSync(filePath, prevBytes, currentBytes) {
  if (!filePath || !existsSync(filePath) || currentBytes <= 0) return '';
  const rawStart =
    prevBytes > 0 && prevBytes < currentBytes
      ? Math.max(0, prevBytes - 512)
      : Math.max(0, currentBytes - BIG_LOG_TAIL_SAMPLE_BYTES);
  const windowBytes = Math.min(BIG_LOG_TAIL_SAMPLE_BYTES, currentBytes - rawStart);
  if (windowBytes <= 0) return '';

  const fd = openSync(filePath, 'r');
  try {
    const objs = parseJsonlByteWindowSync(fd, rawStart, windowBytes, {
      alignStartLine: rawStart > 0,
      trimIncompleteEnd: false
    });
    const parts = [];
    for (const obj of objs) {
      const sig = extractCatalogTranscriptSignal(obj);
      if (!sig || !sig.rawText) continue;
      if (sig.kind === 'user') {
        const cleaned = stripPromptWrapper(sig.rawText);
        if (cleaned) parts.push(cleaned.slice(0, 600));
      } else if (sig.kind === 'assistant') {
        const cleaned = redactSecrets(sig.rawText).slice(0, 600);
        if (cleaned) parts.push(cleaned);
      }
    }
    return parts.join('\n').slice(0, 6000);
  } finally {
    closeSync(fd);
  }
}

function parsePrevCachedLogSize(prevCacheVal = '') {
  if (!prevCacheVal) return 0;
  const parts = String(prevCacheVal).split(':');
  // format v7: "<logMtime>:<logSize>:<summarySig>"
  if (parts.length >= 3) {
    const sz = Number(parts[1]);
    return Number.isFinite(sz) && sz >= 0 ? sz : 0;
  }
  return 0;
}

/**
 * M10: Stat-only fingerprint across `conversation_summaries.db` (mtime+size),
 * `conversation_summaries.db-wal` (mtime+size if present), and max mtime across
 * `brain/<cid>/.system_generated/logs/transcript.jsonl` (< 2 ms for ~50 dirs).
 */
function computeBrainSyncFingerprint() {
  const sumPath = getSummariesDbPath();
  const walPath = `${sumPath}-wal`;
  const brainRoot = getBrainRoot();

  let sumMtime = 0;
  let sumSize = 0;
  let walMtime = 0;
  let walSize = 0;
  let brainMtime = 0;
  let maxLogMtime = 0;
  let maxLogSize = 0;
  let dirCount = 0;

  try {
    if (existsSync(sumPath)) {
      const st = statSync(sumPath);
      sumMtime = Math.floor(st.mtimeMs);
      sumSize = st.size;
    }
  } catch {}
  try {
    if (existsSync(walPath)) {
      const st = statSync(walPath);
      walMtime = Math.floor(st.mtimeMs);
      walSize = st.size;
    }
  } catch {}
  try {
    if (existsSync(brainRoot)) {
      brainMtime = Math.floor(statSync(brainRoot).mtimeMs);
      for (const name of readdirSync(brainRoot)) {
        if (!/^[0-9a-f-]{36}$/i.test(name)) continue;
        dirCount += 1;
        const tc = join(brainRoot, name, '.system_generated', 'logs', 'transcript.jsonl');
        const tf = join(brainRoot, name, '.system_generated', 'logs', 'transcript_full.jsonl');
        try {
          const st = existsSync(tc) ? statSync(tc) : existsSync(tf) ? statSync(tf) : null;
          if (st) {
            const mt = Math.floor(st.mtimeMs);
            if (mt > maxLogMtime) maxLogMtime = mt;
            if (st.size > maxLogSize) maxLogSize = st.size;
          }
        } catch {}
      }
    }
  } catch {}

  return `${resolveActiveDbPath()}|${sumMtime}:${sumSize}|${walMtime}:${walSize}|${brainMtime}:${dirCount}:${maxLogMtime}:${maxLogSize}`;
}

function hasPendingUnmergedLineageInDb(db) {
  try {
    const rows = db
      .prepare(
        `SELECT lower(substr(hs.key, 14)) AS child_cid
         FROM hub_state hs
         JOIN sessions p ON p.id = 'gemini:' || lower(trim(hs.value_json, '"'))
         JOIN sessions c ON c.id = 'gemini:' || lower(substr(hs.key, 14))
         WHERE hs.key LIKE 'relay_parent:%'
           AND p.merged_into = ''
           AND p.id != c.id`
      )
      .all();
    for (const r of rows) {
      if (detectContinuationParentCid(db, r.child_cid)) {
        const activeTip = resolveTransitiveActiveSessionId(db, `gemini:${r.child_cid}`);
        if (activeTip) return true;
      }
    }
  } catch {}

  try {
    const mRows = db
      .prepare(
        `SELECT lower(rm.conversation_id) AS child_cid
         FROM relay_manifests rm
         JOIN sessions p ON p.id = 'gemini:' || lower(rm.parent_cid)
         JOIN sessions c ON c.id = 'gemini:' || lower(rm.conversation_id)
         WHERE rm.parent_cid != ''
           AND p.merged_into = ''
           AND p.id != c.id`
      )
      .all();
    for (const r of mRows) {
      if (detectContinuationParentCid(db, r.child_cid)) {
        const activeTip = resolveTransitiveActiveSessionId(db, `gemini:${r.child_cid}`);
        if (activeTip) return true;
      }
    }
  } catch {}

  return false;
}

function collectBrainCandidatesAndPurgeSubagents(db) {
  const sumPath = getSummariesDbPath();
  const brainRoot = getBrainRoot();
  const topSummaries = new Map();
  const subagentIds = new Set();

  if (existsSync(sumPath)) {
    let sdb;
    try {
      sdb = new DatabaseSync(sumPath, { open: true });
      const rows = sdb
        .prepare(
          `SELECT conversation_id, title, step_count, last_modified_time, workspace_uris, parent_conversation_id
           FROM conversation_summaries`
        )
        .all();
      for (const r of rows) {
        const cid = String(r.conversation_id || '').trim().toLowerCase();
        if (!cid) continue;
        if (r.parent_conversation_id && String(r.parent_conversation_id).trim() !== '') {
          subagentIds.add(cid);
        } else {
          topSummaries.set(cid, {
            title: redactSecrets(r.title || ''),
            stepCount: Number(r.step_count) || 0,
            lastModifiedTime: r.last_modified_time || '',
            cwd: parseWorkspaceCwd(r.workspace_uris || '')
          });
        }
      }
      try {
        const pRows = sdb.prepare(`SELECT conversation_id FROM conversation_parents WHERE parent_id != ''`).all();
        for (const pr of pRows) {
          const scid = String(pr.conversation_id || '').trim().toLowerCase();
          if (scid) {
            subagentIds.add(scid);
            topSummaries.delete(scid);
          }
        }
      } catch {
        // optional table
      }
    } catch {
      // ignore busy summaries db
    } finally {
      try { sdb?.close(); } catch {}
    }
  }

  let mtimeCache = {};
  const cacheRow = db.prepare(`SELECT value_json FROM hub_state WHERE key = 'gemini_brain_sync_v6'`).get();
  if (cacheRow) {
    try { mtimeCache = JSON.parse(cacheRow.value_json) || {}; } catch { mtimeCache = {}; }
  }
  let cacheDirty = false;

  // M07: Unconditionally purge ANY subagent session in `sessions` regardless of `mtimeCache`!
  if (subagentIds.size > 0) {
    const existingGeminiIds = new Set(
      db.prepare(`SELECT id FROM sessions WHERE platform = 'gemini'`).all().map((r) => r.id)
    );
    const delSess = db.prepare(`DELETE FROM sessions WHERE id = ?`);
    const delNote = db.prepare(`DELETE FROM capsule_notes WHERE item_key = ?`);
    for (const subId of subagentIds) {
      const sid = `gemini:${subId}`;
      if (existingGeminiIds.has(sid)) {
        delSess.run(sid);
        delNote.run(`sess:${sid}`);
      }
      if (mtimeCache[subId]) {
        delete mtimeCache[subId];
        cacheDirty = true;
      }
    }
  }

  const candidateIds = new Set(topSummaries.keys());
  if (existsSync(brainRoot)) {
    try {
      for (const rawName of readdirSync(brainRoot)) {
        const name = String(rawName || '').trim().toLowerCase();
        if (isValidCanonicalUuid(name) && !subagentIds.has(name)) {
          candidateIds.add(name);
        }
      }
    } catch {
      // ignore
    }
  }

  // Also include all gemini sessions in DB (active or merged) so out-of-order & late `relay_parent:<cid>` folds run cleanly
  for (const r of db.prepare(`SELECT id FROM sessions WHERE platform = 'gemini'`).all()) {
    const c = String(r.id || '').replace(/^gemini:/, '').trim().toLowerCase();
    if (isValidCanonicalUuid(c) && !subagentIds.has(c)) {
      candidateIds.add(c);
    }
  }

  // C08: Topologically order candidates (oldest ancestor -> newest descendant) so multi-generation chains fold deterministically regardless of UUID sort order
  const parentMap = new Map();
  for (const c of candidateIds) {
    const p = detectContinuationParentCid(db, c);
    if (p) parentMap.set(c, p);
  }
  const visitState = new Map();
  const orderedCandidates = [];
  const visitTopo = (c) => {
    const st = visitState.get(c) || 0;
    if (st === 2) return;
    if (st === 1) return;
    visitState.set(c, 1);
    const p = parentMap.get(c);
    if (p && candidateIds.has(p)) {
      visitTopo(p);
    }
    visitState.set(c, 2);
    orderedCandidates.push(c);
  };
  for (const c of candidateIds) {
    visitTopo(c);
  }

  return {
    topSummaries,
    subagentIds,
    candidateList: orderedCandidates,
    mtimeCache,
    cacheDirty
  };
}

function syncSingleCandidateConversation(db, cid, { topSummaries, subagentIds, blacklist, mtimeCache, force = false }) {
  if (subagentIds.has(cid)) return { synced: false, cacheDirty: false };
  const sessionKey = `gemini:${cid}`;

  // M07: Match pruned_memory_blacklist_v1 against BOTH `cid` and `gemini:${cid}`
  if (blacklist.sessions.has(sessionKey) || blacklist.sessions.has(cid)) {
    return { synced: false, cacheDirty: false };
  }

  const brainRoot = getBrainRoot();
  const summary = topSummaries.get(cid) || null;
  const tcPath = join(brainRoot, cid, '.system_generated', 'logs', 'transcript.jsonl');
  const tfPath = join(brainRoot, cid, '.system_generated', 'logs', 'transcript_full.jsonl');
  const logPath = existsSync(tcPath) ? tcPath : existsSync(tfPath) ? tfPath : '';

  let logMtime = 0;
  let logSize = 0;
  if (logPath) {
    try {
      const st = statSync(logPath);
      logMtime = Math.floor(st.mtimeMs);
      logSize = st.size;
    } catch {
      logMtime = 0;
      logSize = 0;
    }
  }

  const summarySig = summary ? `${summary.title}|${summary.stepCount}` : '';
  const cacheSig = `${logMtime}:${logSize}:${summarySig}`;
  const prevLogSize = parsePrevCachedLogSize(mtimeCache[cid]);

  const existing = db
    .prepare(
      `SELECT id, vault_tag, title, cwd, message_count, user_snippet, searchable_body,
              source_path, started_at, updated_at, distilled_summary, key_takeaways_json,
              privacy_lock, parent_session_id, merged_into
       FROM sessions WHERE id = ?`
    )
    .get(sessionKey);

  // Already folded into a successor session: never resurrect, but DO fold any late unmerged upstream parent into the active tip & propagate late monotonic privacy
  if (existing && existing.merged_into !== '') {
    const activeTipSessionId = resolveTransitiveActiveSessionId(db, existing.merged_into);
    const lateParentCid = detectContinuationParentCid(db, cid);
    if (lateParentCid && activeTipSessionId && activeTipSessionId.startsWith('gemini:')) {
      const lateParentRow = db
        .prepare(`SELECT id, merged_into FROM sessions WHERE id = ?`)
        .get(`gemini:${lateParentCid}`);
      const tipRow = db
        .prepare(
          `SELECT id, vault_tag, title, cwd, message_count, user_snippet, searchable_body,
                  source_path, started_at, updated_at, distilled_summary, key_takeaways_json,
                  privacy_lock, parent_session_id, merged_into
           FROM sessions WHERE id = ? AND merged_into = ''`
        )
        .get(activeTipSessionId);
      if (lateParentRow && lateParentRow.merged_into === '' && tipRow && lateParentRow.id !== tipRow.id) {
        const tipCid = activeTipSessionId.slice(7);
        const tipFields = {
          title: redactSecrets(tipRow.title),
          cwd: tipRow.cwd || '',
          msgCount: Number(tipRow.message_count) || 1,
          finalStarted: tipRow.started_at,
          finalUpdated: tipRow.updated_at,
          autoSummary: redactSecrets(tipRow.distilled_summary),
          autoTakeaways: redactSecrets(tipRow.key_takeaways_json || '[]'),
          snippet: redactSecrets(tipRow.user_snippet || toSummaryPreview(tipRow.distilled_summary, 180)),
          searchableBody: redactSecrets(tipRow.searchable_body),
          vaultTag: tipRow.vault_tag,
          privacyLock: Number(tipRow.privacy_lock) || 0
        };
        db.exec('BEGIN IMMEDIATE');
        try {
          absorbContinuationParentSession(db, lateParentCid, tipCid, tipFields, {
            logPath: tipRow.source_path || '',
            existingChildRow: tipRow,
            forceOverwriteSummary: true
          });
          db.exec('COMMIT');
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch {}
          throw err;
        }
      }
    }

    if (
      Number(existing.privacy_lock) !== 1 &&
      logPath &&
      logSize > 0 &&
      mtimeCache[cid] !== cacheSig
    ) {
      const appended = extractAppendedPrivacySampleSync(logPath, prevLogSize, logSize);
      if (appended && classifyVaultByContentAndPath(appended, '', '') === 'personal_inner') {
        const nowIso = new Date().toISOString();
        const tipTarget = activeTipSessionId || existing.merged_into;
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare(`UPDATE sessions SET vault_tag = 'personal_inner', privacy_lock = 1, updated_at = ? WHERE id = ?`).run(
            nowIso,
            sessionKey
          );
          db.prepare(`UPDATE sessions SET vault_tag = 'personal_inner', privacy_lock = 1, updated_at = ? WHERE id = ?`).run(
            nowIso,
            tipTarget
          );
          db.exec('COMMIT');
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch {}
          throw err;
        }
      }
    }
    if (mtimeCache[cid] !== cacheSig) {
      mtimeCache[cid] = cacheSig;
      return { synced: false, cacheDirty: true };
    }
    return { synced: false, cacheDirty: false };
  }

  const parentCid = detectContinuationParentCid(db, cid);
  const parentInDb = parentCid
    ? db
        .prepare(`SELECT id, vault_tag, privacy_lock, merged_into FROM sessions WHERE id = ?`)
        .get(`gemini:${parentCid}`)
    : null;
  const needsParentFold = Boolean(
    parentInDb && parentInDb.id !== sessionKey && parentInDb.merged_into === ''
  );
  const parentPropagatesPrivate = Boolean(
    parentInDb &&
      (Number(parentInDb.privacy_lock) === 1 || parentInDb.vault_tag === 'personal_inner') &&
      Number(existing?.privacy_lock) !== 1
  );

  if (!force && mtimeCache[cid] === cacheSig && existing && !needsParentFold && !parentPropagatesPrivate) {
    return { synced: false, cacheDirty: false };
  }

  // Incremental fast-path for already-distilled sessions: STILL check late lineage (C08) & appended privacy shift (C10)!
  if (existing && existing.distilled_summary) {
    let upgradedToPrivate =
      Number(existing.privacy_lock) === 1 ||
      existing.vault_tag === 'personal_inner' ||
      parentPropagatesPrivate;

    if (!upgradedToPrivate && logPath && logSize > 0 && (mtimeCache[cid] !== cacheSig || force)) {
      const appended = extractAppendedPrivacySampleSync(logPath, prevLogSize, logSize);
      if (appended && classifyVaultByContentAndPath(appended, '', '') === 'personal_inner') {
        upgradedToPrivate = true;
      }
    }

    const nextUpdated = summary?.lastModifiedTime
      ? normalizeIsoTime(summary.lastModifiedTime, existing.updated_at)
      : existing.updated_at;

    if (needsParentFold || parentPropagatesPrivate || (upgradedToPrivate && Number(existing.privacy_lock) !== 1)) {
      const existingFields = {
        title: redactSecrets(existing.title),
        cwd: existing.cwd || summary?.cwd || '',
        msgCount: Number(existing.message_count) || 1,
        finalStarted: existing.started_at,
        finalUpdated: nextUpdated,
        autoSummary: redactSecrets(existing.distilled_summary),
        autoTakeaways: redactSecrets(existing.key_takeaways_json || '[]'),
        snippet: redactSecrets(existing.user_snippet || toSummaryPreview(existing.distilled_summary, 180)),
        searchableBody: redactSecrets(existing.searchable_body),
        vaultTag: upgradedToPrivate ? 'personal_inner' : existing.vault_tag,
        privacyLock: upgradedToPrivate ? 1 : 0
      };
      db.exec('BEGIN IMMEDIATE');
      try {
        absorbContinuationParentSession(db, parentCid, cid, existingFields, {
          logPath,
          existingChildRow: existing,
          forceOverwriteSummary: needsParentFold
        });
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        throw err;
      }
      mtimeCache[cid] = cacheSig;
      return { synced: true, cacheDirty: true };
    }

    if (summary?.lastModifiedTime && nextUpdated !== existing.updated_at) {
      db.prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`).run(nextUpdated, sessionKey);
    }
    mtimeCache[cid] = cacheSig;
    return { synced: false, cacheDirty: true };
  }

  const userPrompts = [];
  let lastAssistantConclusion = '';
  let startedAt = '';
  let updatedAt = '';
  let sawOnlySystemSubagent = false;
  let firstInputChecked = false;
  let sawInnerSignalInTurns = false;

  const onTranscriptObject = (obj) => {
    const sig = extractCatalogTranscriptSignal(obj);
    if (!sig) return;
    if (sig.createdAt) {
      if (!startedAt) startedAt = sig.createdAt;
      updatedAt = sig.createdAt;
    }
    if (sig.kind === 'user') {
      const rawStr = sig.rawText || '';
      if (!firstInputChecked) {
        firstInputChecked = true;
        if (
          !summary &&
          rawStr.includes('<SYSTEM_MESSAGE>') &&
          !rawStr.includes('<USER_REQUEST>') &&
          /sender=[0-9a-f-]{36}/.test(rawStr)
        ) {
          sawOnlySystemSubagent = true;
        }
      }
      // M12: stripPromptWrapper applies redactSecrets BEFORE any truncation
      const cleaned = stripPromptWrapper(rawStr);
      if (cleaned) {
        if (!sawInnerSignalInTurns && classifyVaultByContentAndPath(cleaned, '', '') === 'personal_inner') {
          sawInnerSignalInTurns = true;
        }
        if (userPrompts.length < 18) {
          userPrompts.push(cleaned.slice(0, 420));
        } else {
          // Keep latest user prompt in tail slot so big-log tail objectives & privacy are captured
          userPrompts[userPrompts.length - 1] = cleaned.slice(0, 420);
        }
      }
    } else if (sig.kind === 'assistant') {
      // M12: Redact full assistant reply BEFORE slicing or deriving summary/takeaways
      const redactedReply = redactSecrets(sig.rawText || '');
      if (redactedReply && redactedReply.trim().length > 30) {
        lastAssistantConclusion = redactedReply.slice(0, 900);
      }
    }
  };

  if (logPath) {
    if (logSize > BIG_TRANSCRIPT_THRESHOLD_BYTES) {
      // M10: Bounded head (96 KiB) + tail (160 KiB) sample in < 3 ms — NEVER parse multi-MB logs synchronously!
      sampleLargeTranscriptHeadTailSync(logPath, logSize, onTranscriptObject);
    } else {
      streamJsonlFileSync(logPath, onTranscriptObject);
    }
  }

  if (sawOnlySystemSubagent) {
    if (existing) {
      db.prepare(`DELETE FROM sessions WHERE id = ?`).run(sessionKey);
    }
    mtimeCache[cid] = cacheSig;
    return { synced: false, cacheDirty: true };
  }

  if (!summary && userPrompts.length === 0) {
    return { synced: false, cacheDirty: false };
  }

  const cleanSummaryTitle = redactSecrets(summary?.title || '');
  const title = redactSecrets(pickMeaningfulTitle(cleanSummaryTitle, userPrompts, cid));
  if (!existing && !needsParentFold && isLowValueThrowawaySession(summary, userPrompts, title)) {
    mtimeCache[cid] = cacheSig;
    return { synced: false, cacheDirty: true };
  }

  const fallbackTime = logMtime ? new Date(logMtime).toISOString() : new Date().toISOString();
  const finalUpdated = normalizeIsoTime(summary?.lastModifiedTime || updatedAt, fallbackTime);
  const finalStarted = normalizeIsoTime(startedAt, finalUpdated);
  const cwd = summary?.cwd || '';
  const cleanConclusion = redactSecrets(
    cleanMarkdownProse(lastAssistantConclusion.replace(/```[\s\S]*?```/g, ' '))
  );
  const autoSummary = redactSecrets(
    cleanConclusion.length >= 36
      ? cleanConclusion.slice(0, 420)
      : (userPrompts.find((p) => p.length > 10) || title).slice(0, 320)
  );
  const autoTakeaways = redactSecrets(
    JSON.stringify(splitCleanHighlights([cleanConclusion, ...userPrompts.slice(-2)], 3))
  );
  const snippet = redactSecrets(toSummaryPreview(autoSummary, 180));
  const rawPromptsBlob = userPrompts.length ? userPrompts.join(' | ') : title;
  const searchableBody = redactSecrets(`${autoSummary} | ${rawPromptsBlob}`).slice(0, 5600);
  let vaultTag = classifyVaultByContentAndPath(rawPromptsBlob, cwd, title);
  if (sawInnerSignalInTurns && vaultTag !== 'personal_inner') {
    if (classifyVaultByContentAndPath(rawPromptsBlob, '', title) === 'personal_inner') {
      vaultTag = 'personal_inner';
    }
  }
  const privacyLock = vaultTag === 'personal_inner' ? 1 : 0;
  const msgCount = Math.max(
    userPrompts.length,
    summary?.stepCount ? Math.ceil(summary.stepCount / 6) : 1
  );

  const fields = {
    title,
    cwd,
    msgCount,
    finalStarted,
    finalUpdated,
    autoSummary,
    autoTakeaways,
    snippet,
    searchableBody,
    vaultTag,
    privacyLock
  };

  // C08 / M08: Child upsert + parent fold execute atomically in ONE BEGIN IMMEDIATE transaction; FTS maintained by triggers
  db.exec('BEGIN IMMEDIATE');
  try {
    absorbContinuationParentSession(db, parentCid, cid, fields, {
      logPath,
      existingChildRow: existing,
      forceOverwriteSummary: false
    });
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }

  mtimeCache[cid] = cacheSig;
  return { synced: true, cacheDirty: true };
}

function persistBrainSyncCache(db, mtimeCache) {
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO hub_state (key, value_json, updated_at)
    VALUES ('gemini_brain_sync_v6', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
  `).run(JSON.stringify(mtimeCache), nowIso);
}

/**
 * Zero-LLM, bounded incremental sync of top-level Gemini conversations from
 * `~/.gemini/antigravity/brain/*` + `conversation_summaries.db` into `memory_hub.sqlite`.
 * Strictly excludes subagent sessions (`parent_conversation_id != ''` or system-invoked subagents).
 */
export function syncGeminiConversationsIncremental(db, force = false) {
  const nowMs = Date.now();
  const fingerprint = computeBrainSyncFingerprint();
  const pendingLineage = hasPendingUnmergedLineageInDb(db);

  if (
    !force &&
    !pendingLineage &&
    fingerprint === lastCompletedSyncFingerprint &&
    nowMs - lastBrainSyncAtMs < 45_000
  ) {
    return { skipped: true, synced: 0 };
  }

  const prep = collectBrainCandidatesAndPurgeSubagents(db);
  const blacklist = loadPrunedBlacklist(db);
  let syncedCount = 0;
  let cacheDirty = prep.cacheDirty;

  for (const cid of prep.candidateList) {
    const res = syncSingleCandidateConversation(db, cid, {
      topSummaries: prep.topSummaries,
      subagentIds: prep.subagentIds,
      blacklist,
      mtimeCache: prep.mtimeCache,
      force
    });
    if (res.synced) syncedCount += 1;
    if (res.cacheDirty) cacheDirty = true;
  }

  if (cacheDirty) {
    persistBrainSyncCache(db, prep.mtimeCache);
  }

  // M10: Record new cursor watermark ONLY AFTER all batches succeed!
  lastCompletedSyncFingerprint = fingerprint;
  lastBrainSyncAtMs = Date.now();

  return { skipped: false, synced: syncedCount };
}

/**
 * M10: Non-blocking chunked incremental sync (`<= 5` transcripts per `setImmediate` tick)
 * so `GET /api/muse/catalog` returns current SQLite catalog immediately without blocking OlympusBus!
 */
export function scheduleAsyncBrainSync({ chunkSize = 5 } = {}) {
  if (asyncSyncInFlight) {
    return { scheduled: false, reason: 'in_flight' };
  }
  const targetDbPath = resolveActiveDbPath();
  const startFingerprint = computeBrainSyncFingerprint();
  if (
    startFingerprint === lastCompletedSyncFingerprint &&
    Date.now() - lastBrainSyncAtMs < 15_000
  ) {
    return { scheduled: false, reason: 'fresh' };
  }

  const safeChunk = Math.max(1, Math.min(5, Number(chunkSize) || 5));
  asyncSyncInFlight = true;

  setImmediate(() => {
    if (!existsSync(targetDbPath)) {
      asyncSyncInFlight = false;
      return;
    }

    let prep;
    let blacklist;
    try {
      const dbInit = openHubDb(targetDbPath);
      try {
        if (
          !hasPendingUnmergedLineageInDb(dbInit) &&
          startFingerprint === lastCompletedSyncFingerprint
        ) {
          asyncSyncInFlight = false;
          return;
        }
        prep = collectBrainCandidatesAndPurgeSubagents(dbInit);
        blacklist = loadPrunedBlacklist(dbInit);
        if (prep.cacheDirty) {
          persistBrainSyncCache(dbInit, prep.mtimeCache);
        }
      } finally {
        dbInit.close();
      }
    } catch {
      asyncSyncInFlight = false;
      return;
    }

    const queue = prep.candidateList;
    let cursor = 0;

    const runNextBatch = () => {
      if (!existsSync(targetDbPath)) {
        asyncSyncInFlight = false;
        return;
      }
      try {
        const dbBatch = openHubDb(targetDbPath);
        let batchDirty = false;
        try {
          const end = Math.min(cursor + safeChunk, queue.length);
          for (; cursor < end; cursor += 1) {
            const res = syncSingleCandidateConversation(dbBatch, queue[cursor], {
              topSummaries: prep.topSummaries,
              subagentIds: prep.subagentIds,
              blacklist,
              mtimeCache: prep.mtimeCache,
              force: false
            });
            if (res.cacheDirty) batchDirty = true;
          }
          if (batchDirty) {
            persistBrainSyncCache(dbBatch, prep.mtimeCache);
          }
        } finally {
          dbBatch.close();
        }

        if (cursor < queue.length) {
          setImmediate(runNextBatch);
        } else {
          // Record cursor ONLY AFTER all batches succeed!
          lastCompletedSyncFingerprint = startFingerprint;
          lastBrainSyncAtMs = Date.now();
          asyncSyncInFlight = false;
        }
      } catch {
        asyncSyncInFlight = false;
      }
    };

    if (queue.length === 0) {
      lastCompletedSyncFingerprint = startFingerprint;
      lastBrainSyncAtMs = Date.now();
      asyncSyncInFlight = false;
    } else {
      setImmediate(runNextBatch);
    }
  });

  return { scheduled: true };
}

const ACADEMY_TITLE_RE =
  /三维重建|3d\s*gaussian|3dgs|nerf|球谐|spherical\s*harmonics|协方差|jacobian|几何修复|板片|缝合|garment|smpl|mesh|数学|回归分析|试验设计|实验设计|方差分析|anova|正交试验|数据挖掘|机器学习|深度学习|神经网络|统计|概率|矩阵|微积分|线性代数|定理|证明|推导|公式|latex|pdflatex|bibtex|springer|论文|arxiv|精读|复现|消融|ablation|benchmark|数据集|赛题|课程|备考|作业|考试|sci-skills|sciskill/i;

const ATELIER_TITLE_RE =
  /olympus|奥林匹斯|万神|神殿|圆厅|rotunda|hestia|hermes|赫尔墨斯|代理|分流|云服务器|vps|prism|雷达|artemis|阿尔忒弥斯|zeus|宙斯|muse|缪斯|apollo|athena|hephaestus|ai-memory-hub|muse-memory-hub|记忆库|companion|gpu|cuda|cluster|算力|mcp|插件|plugin|skill|智能体|模型路由|机器人|agent|实习|求职|fde|前线部署|工作流|antigravity|harness|hook|防爆|上下文优化|前端|后端|网页开发|重构|部署/i;

const DEFAULT_ACADEMY_SCOPES = new Set([
  '科研与学习',
  'academic-research',
  '3d-geometry-research',
  'exam-regression',
  'sci-skills-workflow',
  'train',
  'proj:exam-regression'
]);

const DEFAULT_ATELIER_SCOPES = new Set([
  'muse-memory-hub',
  'ai-memory-hub',
  'olympus-suite',
  'compute-infra',
  'shared-infra',
  '审美模型',
  '产品与创作',
  '职业与商业'
]);

/**
 * Deterministic Five-Wing attribution (`core` | `academy` | `atelier` | `agora` | `sanctuary`).
 */
export function classifyMuseWing(raw, noteRow = null) {
  // 1. SANCTUARY security rule always takes top precedence so personal_inner / privacy_lock never leaks!
  const wingOverrideLower = String(noteRow?.wing_override || '').trim().toLowerCase();
  if (
    raw.vault === 'personal_inner' ||
    raw.vaultTag === 'personal_inner' ||
    Number(raw.privacyLock) === 1 ||
    wingOverrideLower === 'sanctuary'
  ) {
    return 'sanctuary';
  }
  if (wingOverrideLower && WING_META[wingOverrideLower]) {
    return wingOverrideLower;
  }

  // 2. CORE: global_base rules, starred capsules/books, or core handwritten notes
  if (raw.vault === 'global_base' || Number(noteRow?.is_starred) === 1) {
    return 'core';
  }

  const scope = String(raw.projectScope || '').trim();
  const academyScopes = getMergedScopeSet(DEFAULT_ACADEMY_SCOPES, 'academyScopes');
  const atelierScopes = getMergedScopeSet(DEFAULT_ATELIER_SCOPES, 'atelierScopes');
  if (academyScopes.has(scope)) return 'academy';
  if (atelierScopes.has(scope)) return 'atelier';

  const title = String(raw.title || '');
  // Strip generic ~/Documents/Codex/... chat storage path so folder name "Codex" never pollutes atelier!
  const cwd = String(raw.cwd || '').replace(/\/Users\/[^/]+\/Documents\/Codex\/[^\s]*/gi, '');
  const body = String(raw.body || raw.snippet || '').slice(0, 1200);
  const headText = `${title} ${scope}`;

  // Route general sessions cleanly across our 4 symmetrical wings (`core` | `academy` | `atelier` | `sanctuary`)
  if (raw.vaultTag === 'global_general') {
    if (/\/research\b|\/experiments\b|\/papers\b|\/train\b/i.test(cwd) || ACADEMY_TITLE_RE.test(`${title} ${body.slice(0, 240)}`)) {
      return 'academy';
    }
    if (/\/olympus-suite|\/muse-memory-hub|\/ai-memory-hub/i.test(cwd) || ATELIER_TITLE_RE.test(`${title} ${body.slice(0, 240)}`)) {
      return 'atelier';
    }
    return 'core';
  }

  let academyScore = 0;
  let atelierScore = 0;

  const headAcad = headText.match(new RegExp(ACADEMY_TITLE_RE.source, 'gi'));
  const headAtel = headText.match(new RegExp(ATELIER_TITLE_RE.source, 'gi'));
  if (headAcad) academyScore += headAcad.length * 4;
  if (headAtel) atelierScore += headAtel.length * 4;

  if (/\/research\b|\/experiments\b|\/papers\b|\/train\b/i.test(cwd)) academyScore += 7;
  if (/\/olympus-suite|\/muse-memory-hub|\/ai-memory-hub/i.test(cwd)) atelierScore += 7;

  const bodyAcad = body.match(new RegExp(ACADEMY_TITLE_RE.source, 'gi'));
  const bodyAtel = body.match(new RegExp(ATELIER_TITLE_RE.source, 'gi'));
  if (bodyAcad) academyScore += Math.min(5, bodyAcad.length);
  if (bodyAtel) atelierScore += Math.min(5, bodyAtel.length);

  if (academyScore === 0 && atelierScore === 0) {
    return raw.vaultTag === 'work_research' ? 'atelier' : 'core';
  }

  return academyScore >= atelierScore ? 'academy' : 'atelier';
}

function loadNotesMap(db) {
  const map = new Map();
  const rows = db
    .prepare(`SELECT item_key, wing_override, is_starred, marginalia, updated_at FROM capsule_notes`)
    .all();
  for (const r of rows) {
    map.set(r.item_key, r);
  }
  return map;
}

export function getMuseCatalog(
  {
    wing = 'all',
    query,
    q = '',
    limit = 260,
    offset = 0,
    callerAllowInner = false,
    triggerAsyncSync = false,
    windowToken = ''
  } = {},
  guards = {}
) {
  const db = openHubDb();
  try {
    db.exec('PRAGMA cache_size = -256;');

    // M10: Never block HTTP event loop on incremental transcript sync when DB is already populated
    if (triggerAsyncSync) {
      const hasAnySessions = Boolean(
        db.prepare(`SELECT 1 FROM sessions WHERE merged_into = '' LIMIT 1`).get()
      );
      if (!hasAnySessions) {
        syncGeminiConversationsIncremental(db, false);
      } else {
        scheduleAsyncBrainSync();
      }
    }

    const activeCtx = getActiveSessionContext(db, { windowToken });
    const allowInner = Boolean(callerAllowInner === true);
    if (activeCtx?.toggles) {
      activeCtx.toggles.personal_inner = allowInner;
    }

    const notesMap = loadNotesMap(db);
    const effectiveQuery = String(query !== undefined ? query : q || '');
    const queryTrim = effectiveQuery.trim();
    const queryLower = queryTrim.toLowerCase();
    const queryTerms = queryLower ? queryLower.split(/\s+/).filter(Boolean) : [];

    const parsedLimit = Number(limit);
    const safeLimit =
      Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(Math.floor(parsedLimit), 400) : 260;
    const parsedOffset = Number(offset);
    const safeOffset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? Math.floor(parsedOffset) : 0;

    // Preload known continuation lineage child IDs so private ancestor chains are filtered in O(1)
    const cidsWithLineage = new Set();
    try {
      for (const r of db.prepare(`SELECT key FROM hub_state WHERE key LIKE 'relay_parent:%'`).all()) {
        cidsWithLineage.add(String(r.key || '').slice(13).trim().toLowerCase());
      }
      for (const r of db.prepare(`SELECT conversation_id FROM relay_manifests WHERE parent_cid != ''`).all()) {
        cidsWithLineage.add(String(r.conversation_id || '').trim().toLowerCase());
      }
    } catch {}

    const memRows = db
      .prepare(
        `SELECT id, vault, category, project_scope, title, privacy_lock,
                substr(COALESCE(NULLIF(distilled_summary, ''), content), 1, 260) AS summary_raw,
                source_platform, needs_attention, updated_at
         FROM memory_items
         WHERE status = 'active'
         ORDER BY updated_at DESC`
      )
      .all();

    const sessRows = db
      .prepare(
        `SELECT id, platform, vault_tag, title, cwd, message_count, privacy_lock, parent_session_id,
                substr(COALESCE(NULLIF(distilled_summary, ''), NULLIF(user_snippet, ''), searchable_body), 1, 260) AS summary_raw,
                updated_at
         FROM sessions
         WHERE merged_into = ''
         ORDER BY updated_at DESC`
      )
      .all();

    let matchedMemIds = null;
    let matchedSessIds = null;
    if (queryTerms.length > 0) {
      matchedMemIds = new Set();
      matchedSessIds = new Set();
      const pat = `%${queryTrim}%`;
      for (const r of db
        .prepare(
          `SELECT id FROM memory_items
           WHERE status = 'active'
             AND (distilled_summary LIKE ? OR key_takeaways_json LIKE ? OR title LIKE ? OR content LIKE ? OR project_scope LIKE ?)`
        )
        .all(pat, pat, pat, pat, pat)) {
        matchedMemIds.add(r.id);
      }
      for (const r of db
        .prepare(
          `SELECT id FROM sessions
           WHERE merged_into = ''
             AND (distilled_summary LIKE ? OR key_takeaways_json LIKE ? OR title LIKE ? OR searchable_body LIKE ? OR cwd LIKE ? OR platform LIKE ?)`
        )
        .all(pat, pat, pat, pat, pat, pat)) {
        matchedSessIds.add(r.id);
      }
    }

    // M01: Zero count side-channel — when !allowInner, sanctuary & lockedCount are null and ALL counts cover ONLY public items
    const wingCounts = {
      all: 0,
      core: 0,
      academy: 0,
      atelier: 0,
      sanctuary: allowInner ? 0 : null
    };
    const platformCounts = {
      gemini: 0,
      codex: 0,
      zcode: 0,
      claude: 0,
      rules: 0
    };
    const allVisibleItems = [];

    for (const m of memRows) {
      const key = `mem:${m.id}`;
      const note = notesMap.get(key);
      const isPriv = isMemoryRowPrivate(m, note);
      if (isPriv && !allowInner) {
        continue;
      }

      const kind = m.category === 'handwritten_note' ? 'note' : 'rule';
      const w = isPriv
        ? 'sanctuary'
        : classifyMuseWing(
            {
              kind,
              vault: m.vault,
              privacyLock: m.privacy_lock,
              projectScope: m.project_scope,
              title: m.title,
              snippet: m.summary_raw
            },
            note
          );

      if (w === 'sanctuary' && !allowInner) {
        continue;
      }

      platformCounts.rules += 1;
      wingCounts[w] = (Number(wingCounts[w]) || 0) + 1;
      wingCounts.all += 1;

      const summaryPreview = toSummaryPreview(stripPromptWrapper(m.summary_raw), 118);
      const marginalia = redactSecrets(String(note?.marginalia || '').trim());
      const isStarred = Number(note?.is_starred) === 1;

      if (queryTerms.length > 0) {
        const inMarginalia = marginalia && marginalia.toLowerCase().includes(queryLower);
        if (!matchedMemIds.has(m.id) && !inMarginalia) continue;
      }

      if (wing !== 'all') {
        if (wing === 'core') {
          if (w !== 'core' && !isStarred) continue;
        } else if (w !== wing) {
          continue;
        }
      }

      allVisibleItems.push({
        key,
        kind,
        platform: m.source_platform || 'hub',
        platformLabel: PLATFORM_LABELS[m.source_platform] || 'Muse',
        wing: w,
        wingEn: WING_META[w].en,
        wingZh: WING_META[w].zh,
        date: formatDotDate(m.updated_at),
        updatedAt: m.updated_at,
        summaryPreview,
        snippet: summaryPreview,
        isStarred,
        hasMarginalia: Boolean(marginalia),
        conversationId: ''
      });
    }

    const brainRoot = getBrainRoot();
    const relaysDir = getRelaysDir();

    for (const s of sessRows) {
      const key = `sess:${s.id}`;
      const note = notesMap.get(key);
      const cid = s.platform === 'gemini' ? s.id.replace(/^gemini:/, '') : '';
      const cidLower = cid.toLowerCase();

      let isPriv = isSessionRowPrivate(s, note);
      if (
        !isPriv &&
        cidLower &&
        isValidCanonicalUuid(cidLower) &&
        (s.parent_session_id || cidsWithLineage.has(cidLower))
      ) {
        isPriv = isConversationOrAncestorPrivate(db, cidLower, { brainRoot, relaysDir });
      }
      if (isPriv && !allowInner) {
        continue;
      }

      const cleanTitle = stripPromptWrapper(s.title) || redactSecrets(s.title);
      const summaryPreview = toSummaryPreview(stripPromptWrapper(s.summary_raw), 118);
      const w = isPriv
        ? 'sanctuary'
        : classifyMuseWing(
            {
              kind: 'session',
              vaultTag: s.vault_tag,
              privacyLock: s.privacy_lock,
              title: cleanTitle,
              cwd: s.cwd,
              snippet: summaryPreview
            },
            note
          );

      if (w === 'sanctuary' && !allowInner) {
        continue;
      }

      if (platformCounts[s.platform] !== undefined) {
        platformCounts[s.platform] += 1;
      }
      wingCounts[w] = (Number(wingCounts[w]) || 0) + 1;
      wingCounts.all += 1;

      const marginalia = redactSecrets(String(note?.marginalia || '').trim());
      const isStarred = Number(note?.is_starred) === 1;

      if (queryTerms.length > 0) {
        const inMarginalia = marginalia && marginalia.toLowerCase().includes(queryLower);
        if (!matchedSessIds.has(s.id) && !inMarginalia) continue;
      }

      if (wing !== 'all') {
        if (wing === 'core') {
          if (w !== 'core' && !isStarred) continue;
        } else if (w !== wing) {
          continue;
        }
      }

      allVisibleItems.push({
        key,
        kind: 'session',
        platform: s.platform,
        platformLabel: PLATFORM_LABELS[s.platform] || s.platform,
        wing: w,
        wingEn: WING_META[w].en,
        wingZh: WING_META[w].zh,
        date: formatDotDate(s.updated_at),
        updatedAt: s.updated_at,
        summaryPreview,
        snippet: summaryPreview,
        isStarred,
        hasMarginalia: Boolean(marginalia),
        conversationId: cid
      });
    }

    allVisibleItems.sort((a, b) => {
      if (a.isStarred !== b.isStarred) return a.isStarred ? -1 : 1;
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });

    // C11: Bounded pagination
    const totalMatched = allVisibleItems.length;
    const pagedItems = allVisibleItems.slice(safeOffset, safeOffset + safeLimit);

    return {
      ok: true,
      wing,
      query: effectiveQuery,
      sanctuaryLocked: !allowInner,
      lockedCount: allowInner ? 0 : null,
      totalDatabaseMemories: wingCounts.all,
      unlockedCount: wingCounts.all,
      totalMatched,
      limit: safeLimit,
      offset: safeOffset,
      hasMore: safeOffset + pagedItems.length < totalMatched,
      wingCounts,
      platformCounts,
      toggles: activeCtx.toggles,
      activeSession: activeCtx.activeSession,
      guards,
      items: pagedItems,
      updatedAt: new Date().toISOString()
    };
  } finally {
    db.close();
  }
}

function prettifyMathFormula(raw = '') {
  return String(raw || '')
    .replace(/\\text\{([^}]*)\}/g, '$1')
    .replace(/\\mathrm\{([^}]*)\}/g, '$1')
    .replace(/\\mathbf\{([^}]*)\}/g, '$1')
    .replace(/\\Delta(?![a-zA-Z])/g, 'Δ')
    .replace(/\\Sigma(?![a-zA-Z])/g, 'Σ')
    .replace(/\\Omega(?![a-zA-Z])/g, 'Ω')
    .replace(/\\Lambda(?![a-zA-Z])/g, 'Λ')
    .replace(/\\alpha(?![a-zA-Z])/g, 'α')
    .replace(/\\beta(?![a-zA-Z])/g, 'β')
    .replace(/\\gamma(?![a-zA-Z])/g, 'γ')
    .replace(/\\theta(?![a-zA-Z])/g, 'θ')
    .replace(/\\lambda(?![a-zA-Z])/g, 'λ')
    .replace(/\\mu(?![a-zA-Z])/g, 'μ')
    .replace(/\\sigma(?![a-zA-Z])/g, 'σ')
    .replace(/\\cdot(?![a-zA-Z])/g, '·')
    .replace(/\\times(?![a-zA-Z])/g, '×')
    .replace(/\\rightarrow(?![a-zA-Z])|\\to(?![a-zA-Z])/g, '→')
    .replace(/\\approx(?![a-zA-Z])/g, '≈')
    .replace(/\\le(?![a-zA-Z])|\\leq(?![a-zA-Z])/g, '≤')
    .replace(/\\ge(?![a-zA-Z])|\\geq(?![a-zA-Z])/g, '≥')
    .replace(/\\sum(?![a-zA-Z])/g, '∑')
    .replace(/_\{([^}]{1,12})\}/g, '_$1')
    .replace(/\^\{([^}]{1,12})\}/g, '^$1')
    .replace(/\\[a-zA-Z]+/g, '')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractFormulaOrCallout(text = '') {
  if (!text) return '';
  // Require an actual multi-term equation containing '=' (never single tokens like \rightarrow!)
  const candidates = [];
  const displayMath = text.match(/\$\$([^$\n]{6,240})\$\$/);
  if (displayMath) candidates.push(displayMath[1]);
  const inlineMatches = text.matchAll(/\$([^$\n]{6,200})\$/g);
  for (const m of inlineMatches) {
    if (m[1].includes('=')) {
      candidates.push(m[1]);
      break;
    }
  }
  for (const c of candidates) {
    const pretty = prettifyMathFormula(c);
    if (pretty.includes('=') && pretty.length >= 7 && pretty.length <= 160) {
      return pretty;
    }
  }
  return '';
}

function cleanMarkdownProse(str = '') {
  return String(str || '')
    .replace(/^\*\s*\(已加载[^)]*\)\s*\*?/g, '')
    .replace(/\*\*\(已加载[^)]*\)\*\*/g, '')
    .replace(/#{1,6}\s*/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitCleanHighlights(linesOrBlocks = [], maxItems = 4) {
  const out = [];
  const seen = new Set();
  for (const raw of linesOrBlocks) {
    const cleaned = cleanMarkdownProse(stripPromptWrapper(raw))
      .replace(/^[-*•\d.)、\s]+/, '')
      .trim();
    if (!cleaned || cleaned.length < 4) continue;
    const clipped = cleaned.length > 128 ? `${cleaned.slice(0, 126)}…` : cleaned;
    const sig = clipped.slice(0, 32).toLowerCase();
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(clipped);
    if (out.length >= maxItems) break;
  }
  return out;
}

function formatClockHm(iso = '', idx = 0) {
  if (iso) {
    const d = new Date(iso);
    if (!Number.isNaN(d.getTime())) {
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      return `${hh}:${mm}`;
    }
  }
  return `T·${String(idx + 1).padStart(2, '0')}`;
}

function parseJsonArraySafe(raw = '[]') {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export function getMuseItemDetail(key = '', { callerAllowInner = false } = {}) {
  const cleanKey = String(key || '').trim();
  if (!cleanKey) throw createNotFoundOrLockedError();

  const allowInner = Boolean(callerAllowInner === true);
  const db = openHubDb();
  try {
    db.exec('PRAGMA cache_size = -256;');
    const note = db
      .prepare(`SELECT item_key, wing_override, is_starred, marginalia, updated_at FROM capsule_notes WHERE item_key = ?`)
      .get(cleanKey);

    if (cleanKey.startsWith('mem:')) {
      const id = cleanKey.slice(4);
      const m = db
        .prepare(
          `SELECT id, vault, category, project_scope, title, content, distilled_summary, key_takeaways_json, truth_files_json,
                  source_platform, source_ref, status, needs_attention, privacy_lock, created_at, updated_at
           FROM memory_items WHERE id = ? AND status = 'active'`
        )
        .get(id);
      if (!m) throw createNotFoundOrLockedError();

      const isPriv = isMemoryRowPrivate(m, note);
      if (isPriv && !allowInner) {
        throw createNotFoundOrLockedError();
      }

      const kind = m.category === 'handwritten_note' ? 'note' : 'rule';
      const wing = isPriv
        ? 'sanctuary'
        : classifyMuseWing(
            {
              kind,
              vault: m.vault,
              privacyLock: m.privacy_lock,
              projectScope: m.project_scope,
              title: m.title,
              snippet: m.distilled_summary || m.content
            },
            note
          );
      if (wing === 'sanctuary' && !allowInner) {
        throw createNotFoundOrLockedError();
      }

      const redactedContent = redactSecrets(m.content);
      const summaryClean = redactSecrets(
        buildCleanDistilledSummary(redactSecrets(m.distilled_summary), redactedContent)
      );
      const summaryParagraphs = summaryClean
        .split(/\n{2,}/)
        .map((p) => p.trim())
        .filter(Boolean);
      const storedTakeaways = parseJsonArraySafe(redactSecrets(m.key_takeaways_json)).filter(Boolean);
      const keyTakeaways = storedTakeaways.length
        ? storedTakeaways
        : splitCleanHighlights(summaryParagraphs, 3);

      const storedTruthFiles = parseJsonArraySafe(m.truth_files_json).filter((f) => f?.path);
      const truthFiles = storedTruthFiles.length
        ? storedTruthFiles
        : m.source_ref && m.source_ref.startsWith('/') && existsSync(m.source_ref)
          ? [
              {
                path: m.source_ref,
                name: m.source_ref.split('/').pop(),
                kb: Math.round((statSync(m.source_ref).size / 1024) * 10) / 10
              }
            ]
          : [];

      // N02: Include RESEARCH_HANDOFF_VERBATIM_CLAUSE inside memory card continuationPrompt
      const continuationPrompt = [
        `请沿用以下 MUSE 记忆典藏准则与结论（分龛：${WING_META[wing].zh} · 作用域：${m.project_scope}）作为当前对话约束与背景：`,
        RESEARCH_HANDOFF_VERBATIM_CLAUSE,
        '',
        summaryClean
      ].join('\n');

      return {
        ok: true,
        item: {
          key: cleanKey,
          kind,
          platform: m.source_platform || 'hub',
          platformLabel: PLATFORM_LABELS[m.source_platform] || 'Muse',
          wing,
          wingEn: WING_META[wing].en,
          wingZh: WING_META[wing].zh,
          date: formatDotDate(m.updated_at),
          updatedAt: m.updated_at,
          cwd: m.source_ref && m.source_ref.startsWith('/') ? m.source_ref : '',
          projectScope: m.project_scope,
          isStarred: Number(note?.is_starred) === 1,
          marginalia: redactSecrets(note?.marginalia || ''),
          formula: extractFormulaOrCallout(redactedContent),
          distilledSummary: summaryClean,
          summaryParagraphs,
          keyTakeaways,
          highlights: summaryParagraphs,
          truthFiles,
          relayMeta: null,
          continuationPrompt,
          conversationId: ''
        }
      };
    }

    if (cleanKey.startsWith('sess:')) {
      const sessId = cleanKey.slice(5);
      const s = db
        .prepare(
          `SELECT id, platform, vault_tag, title, cwd, message_count, user_snippet,
                  distilled_summary, key_takeaways_json, truth_files_json,
                  source_path, started_at, updated_at, privacy_lock, parent_session_id, merged_into
           FROM sessions WHERE id = ? AND merged_into = ''`
        )
        .get(sessId);
      if (!s) throw createNotFoundOrLockedError();

      const cid = s.platform === 'gemini' ? s.id.replace(/^gemini:/, '') : '';
      const cidLower = cid.toLowerCase();
      const brainRoot = getBrainRoot();
      const relaysDir = getRelaysDir();

      const isPriv =
        isSessionRowPrivate(s, note) ||
        (cidLower && isValidCanonicalUuid(cidLower)
          ? isConversationOrAncestorPrivate(db, cidLower, { brainRoot, relaysDir })
          : false);

      if (isPriv && !allowInner) {
        throw createNotFoundOrLockedError();
      }

      const cleanTitle = stripPromptWrapper(s.title) || redactSecrets(s.title);
      const wing = isPriv
        ? 'sanctuary'
        : classifyMuseWing(
            {
              kind: 'session',
              vaultTag: s.vault_tag,
              privacyLock: s.privacy_lock,
              title: cleanTitle,
              cwd: s.cwd,
              snippet: s.distilled_summary || s.user_snippet
            },
            note
          );

      if (wing === 'sanctuary' && !allowInner) {
        throw createNotFoundOrLockedError();
      }

      const summaryClean = redactSecrets(
        buildCleanDistilledSummary(redactSecrets(s.distilled_summary), redactSecrets(s.user_snippet || cleanTitle))
      );
      const summaryParagraphs = summaryClean
        .split(/\n{2,}/)
        .map((p) => p.trim())
        .filter(Boolean);
      const storedTakeaways = parseJsonArraySafe(redactSecrets(s.key_takeaways_json)).filter(Boolean);
      const keyTakeaways = storedTakeaways.length
        ? storedTakeaways
        : splitCleanHighlights(summaryParagraphs, 3);

      const storedTruthFiles = parseJsonArraySafe(s.truth_files_json).filter((f) => f?.path);
      const truthFiles = storedTruthFiles.length
        ? storedTruthFiles
        : s.cwd && existsSync(s.cwd)
          ? [{ path: s.cwd, name: s.cwd.split('/').pop() || s.cwd, kb: 0 }]
          : [];

      // M06: Missing Relay Guard — compile on demand if brain transcript exists, and verify existsSync(relayPath) BEFORE referencing it!
      let relayPath = '';
      let hasCompiledRelay = false;
      if (cidLower && isValidCanonicalUuid(cidLower)) {
        try {
          relayPath = resolveContainedPath(relaysDir, `${cidLower}.md`);
          hasCompiledRelay = existsSync(relayPath);
        } catch {
          relayPath = '';
          hasCompiledRelay = false;
        }

        if (!hasCompiledRelay && relayPath) {
          let hasBrainTranscript = false;
          try {
            const tc = resolveContainedPath(
              brainRoot,
              join(cidLower, '.system_generated', 'logs', 'transcript.jsonl')
            );
            const tf = resolveContainedPath(
              brainRoot,
              join(cidLower, '.system_generated', 'logs', 'transcript_full.jsonl')
            );
            hasBrainTranscript = existsSync(tc) || existsSync(tf);
          } catch {
            hasBrainTranscript = false;
          }

          if (hasBrainTranscript) {
            try {
              const compiled = compileLosslessRelay(cidLower, {
                callerAllowInner: allowInner,
                enforceAuth: true,
                includeMarkdown: false
              });
              if (compiled?.relayFilePath) {
                relayPath = compiled.relayFilePath;
              }
            } catch (err) {
              if (err?.code === 'NOT_FOUND' || err?.statusCode === 404) {
                throw err;
              }
            }
            hasCompiledRelay = Boolean(relayPath && existsSync(relayPath));
          }
        }
      }

      const isAcademy = wing === 'academy';
      const continuationPrompt =
        cidLower && hasCompiledRelay
          ? [
              `我们接续历史${isAcademy ? '科研' : ''}会话 \`${cidLower}\`（分龛：${WING_META[wing].zh}${s.cwd ? ` · 工作区：\`${s.cwd}\`` : ''}）继续推进。`,
              RESEARCH_HANDOFF_VERBATIM_CLAUSE,
              `- 前序核心结论摘要：${summaryClean.replace(/\n+/g, ' ')}`,
              `1. 请直接用 \`read_file\` 读取 MUSE 已提纯的「100% 用户原话 + 终版结论 + 磁盘真值索引」无损接力卷轴：\`${relayPath}\`（严禁读取原始 \`transcript*.jsonl\`）；`,
              `2. 对照磁盘现存终版代码/文档只读核实当前状态（严禁只输出“已完整读取、已核对”之类的空洞回执），承接上一窗口最后一轮收尾对话与结论，完整汇报你对当前工作的理解、我们已经做了哪些事以及后面还要做什么事，确认无理解偏差后再按我的指示继续推进。`
            ].join('\n')
          : [
              `我们接续历史${isAcademy ? '科研' : ''}进展（来源端：${PLATFORM_LABELS[s.platform] || s.platform}${cidLower ? ` · 会话 \`${cidLower}\`` : ''} · 时间：${formatDotDate(s.updated_at)}${s.cwd ? ` · 工作区：\`${s.cwd}\`` : ''}）继续推进：`,
              RESEARCH_HANDOFF_VERBATIM_CLAUSE,
              `- 历史核心总结：`,
              ...summaryParagraphs.map((p) => `  ${p}`),
              ...keyTakeaways.map((k, idx) => `  ${idx + 1}. ${k}`),
              `- 请结合当前最新磁盘文件只读核实状态（严禁只输出空洞回执），先完整汇报你的理解、我们已经做了哪些事与后面还要做什么事，确认无理解偏差后再继续执行。`
            ].join('\n');

      return {
        ok: true,
        item: {
          key: cleanKey,
          kind: 'session',
          platform: s.platform,
          platformLabel: PLATFORM_LABELS[s.platform] || s.platform,
          wing,
          wingEn: WING_META[wing].en,
          wingZh: WING_META[wing].zh,
          date: formatDotDate(s.updated_at),
          updatedAt: s.updated_at,
          cwd: s.cwd || '',
          projectScope: s.vault_tag,
          isStarred: Number(note?.is_starred) === 1,
          marginalia: redactSecrets(note?.marginalia || ''),
          formula: extractFormulaOrCallout(summaryClean),
          distilledSummary: summaryClean,
          summaryParagraphs,
          keyTakeaways,
          highlights: summaryParagraphs,
          truthFiles,
          relayMeta: cidLower
            ? {
                hasCompiledRelay,
                relayFilePath: hasCompiledRelay ? relayPath : ''
              }
            : null,
          continuationPrompt,
          conversationId: cidLower
        }
      };
    }

    throw createNotFoundOrLockedError();
  } finally {
    db.close();
  }
}

export function saveMuseNote(payload = {}, { callerAllowInner = false } = {}) {
  const allowInner = Boolean(callerAllowInner === true);
  const db = openHubDb();
  try {
    db.exec('PRAGMA cache_size = -256;');
    const now = new Date().toISOString();

    db.exec('BEGIN IMMEDIATE');
    try {
      // Mode 1: Create a brand-new handwritten inspiration capsule / manuscript
      if (payload.createNew) {
        // M12: Redact secrets BEFORE deriving title, summary, or takeaways
        const content = redactSecrets(String(payload.content || '').trim());
        if (!content) {
          const err = new Error('新建手札需填写总结或正文内容');
          err.statusCode = 400;
          err.code = 'EMPTY_CONTENT';
          throw err;
        }
        const rawRequestedWing = String(payload.wing || payload.wingOverride || 'core')
          .trim()
          .toLowerCase();
        const targetWing = WING_META[rawRequestedWing] ? rawRequestedWing : 'core';
        if (targetWing === 'sanctuary' && !allowInner) {
          throw createNotFoundOrLockedError();
        }

        const derivedTitle = redactSecrets(
          String(payload.title || '').trim() || toSummaryPreview(content, 42)
        );
        const vault =
          targetWing === 'sanctuary'
            ? 'personal_inner'
            : targetWing === 'core'
              ? 'global_base'
              : 'work_research';
        const privacyLock = targetWing === 'sanctuary' ? 1 : 0;

        const cleanSum = redactSecrets(buildCleanDistilledSummary(content, derivedTitle));
        const takeawaysJson = redactSecrets(
          JSON.stringify(splitCleanHighlights(cleanSum.split(/\r?\n/), 4))
        );
        const id = `note:${Date.now().toString(36)}-${createHash('sha1').update(derivedTitle + now).digest('hex').slice(0, 6)}`;
        db.prepare(`
          INSERT INTO memory_items (
            id, vault, category, project_scope, title, content, distilled_summary, key_takeaways_json,
            source_platform, source_ref, status, needs_attention, confidence, created_at, updated_at, privacy_lock
          ) VALUES (?, ?, 'handwritten_note', ?, ?, ?, ?, ?, 'muse', 'muse-v6-sanctum', 'active', 0, 'high', ?, ?, ?)
        `).run(
          id,
          vault,
          targetWing,
          derivedTitle.slice(0, 120),
          content.slice(0, 4000),
          cleanSum.slice(0, 4000),
          takeawaysJson,
          now,
          now,
          privacyLock
        );

        const itemKey = `mem:${id}`;
        const isStarred = payload.isStarred ? 1 : targetWing === 'core' ? 1 : 0;
        const marginalia = redactSecrets(String(payload.marginalia || '').trim()).slice(0, 24000);

        db.prepare(`
          INSERT INTO capsule_notes (item_key, wing_override, is_starred, marginalia, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(item_key) DO UPDATE SET
            wing_override = excluded.wing_override,
            is_starred = excluded.is_starred,
            marginalia = excluded.marginalia,
            updated_at = excluded.updated_at
        `).run(itemKey, targetWing, isStarred, marginalia, now);

        db.exec('COMMIT');
        return {
          ok: true,
          key: itemKey,
          created: true,
          isStarred: Boolean(isStarred),
          wingOverride: targetWing,
          updatedFields: ['created']
        };
      }

      // Mode 2: Partial transactional update for an existing capsule (`mem:<id>`) or book (`sess:<id>`)
      const itemKey = String(payload.key || '').trim();
      if (!itemKey || (!itemKey.startsWith('mem:') && !itemKey.startsWith('sess:'))) {
        throw createNotFoundOrLockedError();
      }

      const prev = db
        .prepare(`SELECT item_key, wing_override, is_starred FROM capsule_notes WHERE item_key = ?`)
        .get(itemKey);

      let targetKind = '';
      let targetId = '';
      let targetRow = null;
      let existingIsPrivate = false;

      if (itemKey.startsWith('mem:')) {
        targetKind = 'mem';
        targetId = itemKey.slice(4);
        targetRow = db
          .prepare(`SELECT id, vault, privacy_lock, status FROM memory_items WHERE id = ? AND status = 'active'`)
          .get(targetId);
        if (!targetRow) throw createNotFoundOrLockedError();
        existingIsPrivate = isMemoryRowPrivate(targetRow, prev);
      } else {
        targetKind = 'sess';
        targetId = itemKey.slice(5);
        targetRow = db
          .prepare(
            `SELECT id, platform, vault_tag, privacy_lock, merged_into
             FROM sessions WHERE id = ? AND merged_into = ''`
          )
          .get(targetId);
        if (!targetRow) throw createNotFoundOrLockedError();
        const cid =
          targetRow.platform === 'gemini' ? targetRow.id.replace(/^gemini:/, '').toLowerCase() : '';
        existingIsPrivate =
          isSessionRowPrivate(targetRow, prev) ||
          (cid && isValidCanonicalUuid(cid)
            ? isConversationOrAncestorPrivate(db, cid, {
                brainRoot: getBrainRoot(),
                relaysDir: getRelaysDir()
              })
            : false);
      }

      const hasWingOverride =
        Object.prototype.hasOwnProperty.call(payload, 'wingOverride') &&
        payload.wingOverride !== undefined;
      const hasIsStarred =
        Object.prototype.hasOwnProperty.call(payload, 'isStarred') &&
        payload.isStarred !== undefined;
      const hasMarginalia =
        Object.prototype.hasOwnProperty.call(payload, 'marginalia') &&
        payload.marginalia !== undefined;

      let requestedWing = '';
      if (hasWingOverride) {
        requestedWing = String(payload.wingOverride || '').trim().toLowerCase();
        if (requestedWing !== '' && !WING_META[requestedWing]) {
          const err = new Error(`无效的分龛标识: ${payload.wingOverride}`);
          err.statusCode = 400;
          err.code = 'INVALID_WING';
          throw err;
        }
      }

      // C04: Require callerAllowInner whenever existing item/note is private OR moving to sanctuary
      const touchesSanctuary = hasWingOverride && requestedWing === 'sanctuary';
      if ((existingIsPrivate || touchesSanctuary) && !allowInner) {
        throw createNotFoundOrLockedError();
      }

      // C10: Monotonic privacy lock — never allow downgrading a privacy_lock = 1 / sanctuary item out of 'sanctuary'
      if (
        hasWingOverride &&
        requestedWing !== 'sanctuary' &&
        (Number(targetRow.privacy_lock) === 1 || existingIsPrivate)
      ) {
        const err = new Error('私密心绪条目受单向隐私锁保护，不可移出 SANCTUARY');
        err.statusCode = 400;
        err.code = 'MONOTONIC_PRIVACY_LOCK';
        throw err;
      }

      if (touchesSanctuary) {
        if (targetKind === 'mem') {
          db.prepare(
            `UPDATE memory_items SET vault = 'personal_inner', privacy_lock = 1, updated_at = ? WHERE id = ?`
          ).run(now, targetId);
        } else {
          db.prepare(
            `UPDATE sessions SET vault_tag = 'personal_inner', privacy_lock = 1, updated_at = ? WHERE id = ?`
          ).run(now, targetId);
          if (targetRow.platform === 'gemini') {
            const cid = targetRow.id.replace(/^gemini:/, '').toLowerCase();
            db.prepare(
              `UPDATE relay_manifests SET vault_tag = 'personal_inner', privacy_lock = 1, updated_at = ? WHERE conversation_id = ?`
            ).run(now, cid);
          }
        }
      }

      // M15: Partial column update — ONLY modify columns explicitly present in payload
      const updatedFields = [];
      if (hasWingOverride) updatedFields.push('wingOverride');
      if (hasIsStarred) updatedFields.push('isStarred');
      if (hasMarginalia) updatedFields.push('marginalia');

      if (!prev) {
        const initWing = hasWingOverride
          ? requestedWing
          : existingIsPrivate
            ? 'sanctuary'
            : '';
        const initStar = hasIsStarred ? (payload.isStarred ? 1 : 0) : 0;
        const initMarg = hasMarginalia
          ? redactSecrets(String(payload.marginalia ?? '').trim()).slice(0, 24000)
          : '';
        db.prepare(`
          INSERT INTO capsule_notes (item_key, wing_override, is_starred, marginalia, updated_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(itemKey, initWing, initStar, initMarg, now);
      } else if (updatedFields.length > 0) {
        const setClauses = [];
        const setParams = [];
        if (hasWingOverride) {
          setClauses.push('wing_override = ?');
          setParams.push(requestedWing);
        }
        if (hasIsStarred) {
          setClauses.push('is_starred = ?');
          setParams.push(payload.isStarred ? 1 : 0);
        }
        if (hasMarginalia) {
          setClauses.push('marginalia = ?');
          setParams.push(redactSecrets(String(payload.marginalia ?? '').trim()).slice(0, 24000));
        }
        setClauses.push('updated_at = ?');
        setParams.push(now, itemKey);
        db.prepare(`UPDATE capsule_notes SET ${setClauses.join(', ')} WHERE item_key = ?`).run(
          ...setParams
        );
      }

      const afterNote = db
        .prepare(`SELECT wing_override, is_starred FROM capsule_notes WHERE item_key = ?`)
        .get(itemKey);

      db.exec('COMMIT');

      // C04: Minimal response — NEVER echo back existing marginalia text!
      return {
        ok: true,
        key: itemKey,
        isStarred: Boolean(afterNote?.is_starred),
        wingOverride: afterNote?.wing_override || '',
        updatedFields
      };
    } catch (txErr) {
      try { db.exec('ROLLBACK'); } catch {}
      throw txErr;
    }
  } finally {
    db.close();
  }
}

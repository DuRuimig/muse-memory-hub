import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { classifyVaultByContentAndPath } from './db.mjs';

const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidCanonicalUuid(value = '') {
  return CANONICAL_UUID_RE.test(String(value || '').trim());
}

export function assertCanonicalUuid(value = '', label = '会话 UUID') {
  const s = String(value || '').trim().toLowerCase();
  if (!CANONICAL_UUID_RE.test(s)) {
    const err = new Error(`非法 ${label}`);
    err.statusCode = 400;
    err.code = 'INVALID_UUID';
    throw err;
  }
  return s;
}

/**
 * Verifies that `targetPath` strictly resides inside `baseRoot` with zero symlink traversal escape (closes C03).
 */
export function resolveContainedPath(baseRoot, relativeChild, { mustExist = false } = {}) {
  const absRoot = existsSync(baseRoot) ? realpathSync(baseRoot) : resolve(baseRoot);
  const candidate = resolve(absRoot, relativeChild);
  if (candidate !== absRoot && !candidate.startsWith(absRoot + sep)) {
    const err = new Error('路径越界拒绝访问');
    err.statusCode = 403;
    err.code = 'PATH_OUT_OF_BOUNDS';
    throw err;
  }
  if (existsSync(candidate)) {
    const lst = lstatSync(candidate);
    if (lst.isSymbolicLink()) {
      const err = new Error('禁止访问符号链接归档');
      err.statusCode = 403;
      err.code = 'SYMLINK_FORBIDDEN';
      throw err;
    }
    const realCand = realpathSync(candidate);
    if (realCand !== absRoot && !realCand.startsWith(absRoot + sep)) {
      const err = new Error('真实路径越界拒绝访问');
      err.statusCode = 403;
      err.code = 'REALPATH_OUT_OF_BOUNDS';
      throw err;
    }
    return realCand;
  }
  if (mustExist) {
    const err = new Error('未找到对应记忆条目');
    err.statusCode = 404;
    err.code = 'NOT_FOUND';
    throw err;
  }
  return candidate;
}

export function createNotFoundOrLockedError() {
  const err = new Error('未找到对应记忆条目');
  err.statusCode = 404;
  err.code = 'NOT_FOUND';
  return err;
}

function hashWindowToken(rawToken = '') {
  return createHash('sha256').update(`muse-win:${rawToken}`).digest('hex');
}

export function purgeExpiredWindowTokens(db, nowMs = Date.now()) {
  try {
    db.prepare(`DELETE FROM ui_window_tokens WHERE expires_ms <= ?`).run(nowMs);
  } catch {}
}

/**
 * Issues a short-lived capability token bound to a single Olympus UI window mount instance (closes C01, M13).
 * Completely isolated from AI `session_scopes` and `pending_session_patch`.
 */
export function issueWindowSessionToken(db, { windowId = '', ttlMs = 2 * 3600 * 1000 } = {}) {
  const nowMs = Date.now();
  purgeExpiredWindowTokens(db, nowMs);
  const winId = String(windowId || randomBytes(8).toString('hex')).slice(0, 64);
  const rawToken = randomBytes(32).toString('hex');
  const tokenHash = hashWindowToken(rawToken);
  const expiresMs = nowMs + Math.max(30_000, Number(ttlMs) || 3600_000);
  db.prepare(`
    INSERT INTO ui_window_tokens (token_hash, window_id, allow_inner, expires_ms, updated_at)
    VALUES (?, ?, 0, ?, ?)
  `).run(tokenHash, winId, expiresMs, new Date(nowMs).toISOString());
  return {
    windowToken: rawToken,
    windowId: winId,
    allowInner: false,
    expiresAtMs: expiresMs
  };
}

export function verifyWindowSessionToken(db, rawToken = '') {
  const tok = String(rawToken || '').trim();
  if (!tok || tok.length < 32) {
    return { valid: false, windowId: '', allowInner: false, expiresAtMs: 0 };
  }
  const nowMs = Date.now();
  const tokenHash = hashWindowToken(tok);
  const row = db
    .prepare(`SELECT window_id, allow_inner, expires_ms FROM ui_window_tokens WHERE token_hash = ?`)
    .get(tokenHash);
  if (!row || Number(row.expires_ms) <= nowMs) {
    if (row) {
      try { db.prepare(`DELETE FROM ui_window_tokens WHERE token_hash = ?`).run(tokenHash); } catch {}
    }
    return { valid: false, windowId: '', allowInner: false, expiresAtMs: 0 };
  }
  return {
    valid: true,
    windowId: row.window_id,
    allowInner: Boolean(row.allow_inner),
    expiresAtMs: Number(row.expires_ms)
  };
}

export function setWindowSanctuaryUnlock(db, rawToken = '', unlock = false, { unlockTtlMs = 15 * 60 * 1000 } = {}) {
  const check = verifyWindowSessionToken(db, rawToken);
  if (!check.valid) {
    const err = new Error('窗口会话凭证无效或已过期，请刷新内殿');
    err.statusCode = 403;
    err.code = 'INVALID_WINDOW_TOKEN';
    throw err;
  }
  const nowMs = Date.now();
  const tokenHash = hashWindowToken(String(rawToken).trim());
  const nextAllow = unlock ? 1 : 0;
  const nextExpires = unlock ? nowMs + Math.max(15_000, Number(unlockTtlMs) || 900_000) : nowMs + 2 * 3600 * 1000;
  db.prepare(`
    UPDATE ui_window_tokens
    SET allow_inner = ?, expires_ms = ?, updated_at = ?
    WHERE token_hash = ?
  `).run(nextAllow, nextExpires, new Date(nowMs).toISOString(), tokenHash);
  return {
    ok: true,
    windowId: check.windowId,
    allowInner: Boolean(nextAllow),
    sanctuaryLocked: !nextAllow,
    expiresAtMs: nextExpires
  };
}

export function revokeWindowSessionToken(db, rawToken = '') {
  const tok = String(rawToken || '').trim();
  if (!tok) return { ok: true };
  const tokenHash = hashWindowToken(tok);
  db.prepare(`DELETE FROM ui_window_tokens WHERE token_hash = ?`).run(tokenHash);
  return { ok: true };
}

/**
 * Unified privacy predicate shared by router, search, catalog, detail, note-save, dashboard, and relay (closes C02, C04).
 */
export function isMemoryRowPrivate(memRow, noteRow = null) {
  if (!memRow) return true;
  if (memRow.vault === 'personal_inner') return true;
  if (Number(memRow.privacy_lock) === 1) return true;
  if (String(noteRow?.wing_override || '').toLowerCase() === 'sanctuary') return true;
  return false;
}

export function isSessionRowPrivate(sessRow, noteRow = null) {
  if (!sessRow) return true;
  if (sessRow.vault_tag === 'personal_inner') return true;
  if (Number(sessRow.privacy_lock) === 1) return true;
  if (String(noteRow?.wing_override || '').toLowerCase() === 'sanctuary') return true;
  return false;
}

/**
 * Checks whether a Gemini conversation UUID (or ANY ancestor in its continuation chain) is private/SANCTUARY (closes C03).
 * Unclassified standalone relays/transcripts are conservatively inspected before granting access; unreadable/unknown defaults to private (fail-closed).
 */
export function isConversationOrAncestorPrivate(db, conversationId, { brainRoot = '', relaysDir = '' } = {}) {
  if (!isValidCanonicalUuid(conversationId)) return true;
  const startCid = String(conversationId).trim().toLowerCase();
  const visited = new Set();
  let cur = startCid;

  while (cur && !visited.has(cur) && visited.size < 64) {
    visited.add(cur);
    const sessId = `gemini:${cur}`;
    const sessRow = db
      .prepare(`SELECT vault_tag, privacy_lock, parent_session_id FROM sessions WHERE id = ?`)
      .get(sessId);
    const noteRow = db
      .prepare(`SELECT wing_override FROM capsule_notes WHERE item_key = ?`)
      .get(`sess:${sessId}`);
    const manifestRow = db
      .prepare(`SELECT vault_tag, privacy_lock, parent_cid FROM relay_manifests WHERE conversation_id = ?`)
      .get(cur);

    if (sessRow && isSessionRowPrivate(sessRow, noteRow)) return true;
    if (noteRow && String(noteRow.wing_override || '').toLowerCase() === 'sanctuary') return true;
    if (manifestRow && (manifestRow.vault_tag === 'personal_inner' || Number(manifestRow.privacy_lock) === 1)) {
      return true;
    }

    // If completely unclassified in DB, conservatively classify from standalone relay or transcript header
    if (!sessRow && !manifestRow) {
      let sampleText = '';
      if (relaysDir) {
        try {
          const rp = resolveContainedPath(relaysDir, `${cur}.md`);
          if (existsSync(rp)) sampleText = readFileSync(rp, 'utf8').slice(0, 8000);
        } catch {
          return true;
        }
      }
      if (!sampleText && brainRoot) {
        try {
          const tp = resolveContainedPath(brainRoot, join(cur, '.system_generated', 'logs', 'transcript.jsonl'));
          if (existsSync(tp)) sampleText = readFileSync(tp, 'utf8').slice(0, 8000);
        } catch {
          return true;
        }
      }
      if (!sampleText) {
        // Unknown & unreadable object: fail-closed
        return true;
      }
      const guessed = classifyVaultByContentAndPath(sampleText, '', '');
      if (guessed === 'personal_inner') {
        return true;
      }
    }

    // Follow parent lineage edge
    let nextParent = '';
    if (manifestRow?.parent_cid && isValidCanonicalUuid(manifestRow.parent_cid)) {
      nextParent = manifestRow.parent_cid.toLowerCase();
    } else if (sessRow?.parent_session_id && sessRow.parent_session_id.startsWith('gemini:')) {
      const cand = sessRow.parent_session_id.slice(7);
      if (isValidCanonicalUuid(cand)) nextParent = cand.toLowerCase();
    } else {
      const pRow = db.prepare(`SELECT value_json FROM hub_state WHERE key = ?`).get(`relay_parent:${cur}`);
      if (pRow?.value_json) {
        const cand = String(pRow.value_json).replace(/^"|"$/g, '').trim();
        if (isValidCanonicalUuid(cand)) nextParent = cand.toLowerCase();
      }
    }
    cur = nextParent;
  }

  return false;
}

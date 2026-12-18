import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { openHubDb, redactSecrets } from './db.mjs';
import { getMergedProjectSlugAliases } from './muse-config.mjs';
import {
  createNotFoundOrLockedError,
  isConversationOrAncestorPrivate,
  isMemoryRowPrivate,
  isValidCanonicalUuid,
  verifyWindowSessionToken
} from './auth-policy.mjs';

function scoreRelevance(item, terms) {
  if (!terms.length) return 1;
  const hay = `${item.title}\n${item.project_scope}\n${item.category}\n${item.content}`.toLowerCase();
  let score = 0;
  for (const t of terms) {
    if (!t) continue;
    if (item.title.toLowerCase().includes(t)) score += 6;
    if (item.project_scope.toLowerCase().includes(t)) score += 4;
    if (hay.includes(t)) score += 2;
  }
  return score;
}

function splitQueryTerms(query = '') {
  return String(query)
    .toLowerCase()
    .split(/[\s,，。；;、/|]+/)
    .map(s => s.trim())
    .filter(s => s.length >= 1)
    .slice(0, 12);
}

/**
 * Strict project-level & domain-level isolation filter inside work_research:
 * 1. Project-specific slugs (whether `proj:/abs/path`, `proj:slug`, or bare project slugs
 *    like `train`, `olympus-suite`, `muse-memory-hub`) ONLY load when `cwd` matches that
 *    project or `topic` explicitly names it.
 * 2. Compute-infra items ONLY load when topic/cwd involves GPU/cluster/remote compute.
 * 3. Domain rules (`职业与商业`, `审美模型`, `科研与学习`, `产品与创作`) ONLY load when relevant to topic/cwd.
 */
const DOMAIN_KEYWORDS = {
  '职业与商业': /求职|简历|实习|职业|商业|变现|收入|面试|offer|方向规划/i,
  '审美模型': /ui|界面|视觉|设计|排版|配色|网页|前端|组件|审美|卡片|窗口|主题|olympus|prism/i,
  '产品与创作': /产品|工具|应用|网页|软件|创作|交互|动效|动画|gsap|桌面端|开发|架构/i,
  '科研与学习': /论文|科研|三维重建|数学|公式|定理|推导|学习|课程|实验|复现|精读|garment|mesh|3d/i,
};

const GENERIC_DIR_NAMES = new Set([
  'src', 'app', 'lib', 'bin', 'test', 'tests', 'tmp', 'temp',
  'work', 'code', 'project', 'projects', 'docs', 'data', 'main',
  'dev', 'train', 'scratch', 'downloads', 'documents', 'desktop'
]);

const DEFAULT_PROJECT_SLUG_ALIASES = {
  'muse-memory-hub': ['muse-memory-hub', 'ai-memory-hub'],
  'ai-memory-hub': ['ai-memory-hub', 'muse-memory-hub'],
  'olympus-suite': ['olympus-suite', 'olympus'],
  'exam-regression': ['exam-regression'],
  'train': ['proj:train']
};

function hasExplicitProjectToken(topicText = '', token = '') {
  const tok = String(token || '').trim();
  if (!tok || !topicText) return false;
  const esc = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (/^[a-z0-9.:_-]+$/i.test(tok)) {
    return new RegExp(`(?<![a-z0-9_-])${esc}(?![a-z0-9_-])`, 'i').test(topicText);
  }
  return topicText.toLowerCase().includes(tok.toLowerCase());
}

export function passesProjectScopeIsolation(scopeOrItem, cwd = '', topic = '') {
  const scope = (
    typeof scopeOrItem === 'string'
      ? scopeOrItem
      : String(scopeOrItem?.project_scope || '')
  ).trim();
  if (!scope || scope === 'global') return true;

  const rawCwd = String(cwd || '').trim();
  const normCwd = rawCwd ? resolve(rawCwd).replace(/\/+$/, '') : '';
  const normCwdLower = normCwd.toLowerCase();
  const normTopic = String(topic || '').trim();
  const normTopicLower = normTopic.toLowerCase();
  const combined = `${normCwdLower} ${normTopicLower}`;

  if (DOMAIN_KEYWORDS[scope]) {
    return DOMAIN_KEYWORDS[scope].test(combined);
  }

  if (scope === 'compute-infra' || scope === 'shared-infra') {
    return /gpu|cuda|cluster|cloud-gpu|算力|显卡|服务器|远程|跑批|集群|训练节点|sci-skills/i.test(combined);
  }

  const projectSlugAliases = getMergedProjectSlugAliases(DEFAULT_PROJECT_SLUG_ALIASES);
  const target = scope.startsWith('proj:') ? scope.slice(5).trim() : scope;
  if (!target) return true;

  if (target.startsWith('/')) {
    const normProj = resolve(target).replace(/\/+$/, '');
    if (normCwd && (normCwd === normProj || normCwd.startsWith(normProj + '/'))) {
      return true;
    }
    const slug = (normProj.split('/').filter(Boolean).pop() || '').toLowerCase();
    if (!slug) return false;
    const aliases = new Set(projectSlugAliases[slug] || []);
    if (!GENERIC_DIR_NAMES.has(slug) && slug.length >= 3) {
      aliases.add(slug);
    }
    for (const alias of aliases) {
      if (hasExplicitProjectToken(normTopic, alias)) return true;
    }
    return false;
  }

  const slugLower = target.toLowerCase();
  if (normCwd && !GENERIC_DIR_NAMES.has(slugLower)) {
    const segments = normCwdLower.split('/').filter(Boolean);
    if (segments.includes(slugLower)) {
      return true;
    }
  }

  const aliases = new Set(projectSlugAliases[slugLower] || []);
  if (!GENERIC_DIR_NAMES.has(slugLower) && slugLower.length >= 3) {
    aliases.add(slugLower);
  }
  for (const alias of aliases) {
    if (hasExplicitProjectToken(normTopic, alias)) return true;
  }
  return false;
}

/**
 * In Gemini / Codex where `~/.gemini/AGENTS.md` (`~/.codex/AGENTS.md`) is already
 * unconditionally mounted into the system prompt, skip verbatim `obs-global:*` /
 * `obs-domain:*` base rules in `global_base` unless explicitly requested, keeping
 * only incremental `cap:*` / `clean:*` or `needs_attention` items to eliminate triple-injection.
 */
function isRedundantWithMountedAgentsMd(item, client = 'gemini') {
  if (item.vault !== 'global_base') return false;
  if (item.needs_attention) return false;
  if (!['gemini', 'codex'].includes(String(client || '').toLowerCase())) return false;
  return item.id.startsWith('obs-global:') || item.id.startsWith('obs-domain:');
}

export function resolveSessionDescriptor({
  session_id = '',
  client = 'gemini',
  cwd = '',
  intent = 'work_code_research'
} = {}) {
  const normClient = String(client || 'gemini').trim().toLowerCase() || 'gemini';
  const sid = String(session_id || '').trim();
  const normCwd = String(cwd || '').trim().replace(/\/+$/, '');
  const folder = normCwd ? normCwd.split('/').pop() : '';

  if (sid) {
    return {
      session_key: `${normClient}:sid:${sid}`,
      client: normClient,
      cwd: normCwd,
      label: folder ? `${folder} · 对话 ${sid.slice(0, 6)}` : `对话 ${sid.slice(0, 6)} (${normClient})`
    };
  }
  if (normCwd) {
    return {
      session_key: `${normClient}:cwd:${normCwd}`,
      client: normClient,
      cwd: normCwd,
      label: `项目 ${folder} (${normClient})`
    };
  }
  const bucketLabel = intent === 'personal_emotion_growth'
    ? '情感与成长对话'
    : intent === 'personal_tailored_design'
      ? '个人化设计对话'
      : intent === 'work_code_research'
        ? '科研与代码对话'
        : '日常通用对话';
  return {
    session_key: `${normClient}:intent:${intent}`,
    client: normClient,
    cwd: '',
    label: `${bucketLabel} (${normClient})`
  };
}

function readJsonState(db, key, fallback = null) {
  const row = db.prepare(`SELECT value_json FROM hub_state WHERE key = ?`).get(key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value_json);
  } catch {
    return fallback;
  }
}

function writeJsonState(db, key, val, now = new Date().toISOString()) {
  db.prepare(`
    INSERT INTO hub_state (key, value_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
  `).run(key, JSON.stringify(val), now);
}

export function getActiveSessionContext(db, { windowToken = '' } = {}) {
  const activeMeta = readJsonState(db, 'active_session_meta', null);
  const pending = readJsonState(db, 'pending_session_patch', null);
  const tokenState = windowToken
    ? verifyWindowSessionToken(db, windowToken)
    : { valid: false, windowId: '', allowInner: false, expiresAtMs: 0 };
  const allowInner = Boolean(tokenState.valid && tokenState.allowInner === true);

  let base = {
    global_base: true,
    work_research: false,
    personal_inner: allowInner,
    raw_archive: false
  };
  let sessionInfo = {
    session_key: 'default:standby',
    label: '待命 · 随下一个对话自动锁定',
    client: 'auto',
    cwd: '',
    has_pending_patch: false
  };

  if (activeMeta?.session_key) {
    const row = db.prepare(`SELECT * FROM session_scopes WHERE session_key = ?`).get(activeMeta.session_key);
    if (row) {
      base = {
        global_base: Boolean(row.global_base),
        work_research: Boolean(row.work_research),
        personal_inner: allowInner,
        raw_archive: false
      };
      sessionInfo = {
        session_key: row.session_key,
        label: row.label || activeMeta.label || row.session_key,
        client: row.client,
        cwd: row.cwd,
        has_pending_patch: false
      };
    }
  }

  if (pending) {
    const expiresAt = typeof pending.expiresAt === 'number' ? pending.expiresAt : 0;
    const isFresh = expiresAt > Date.now();
    const patchObj = pending.patch && typeof pending.patch === 'object' ? pending.patch : null;
    if (isFresh && patchObj && pending.targetClient && pending.targetSessionId) {
      for (const k of ['global_base', 'work_research']) {
        if (typeof patchObj[k] === 'boolean') {
          base[k] = patchObj[k];
          sessionInfo.has_pending_patch = true;
        }
      }
      if (typeof patchObj.personal_inner === 'boolean') {
        sessionInfo.has_pending_patch = true;
      }
    }
  }

  // UI callers NEVER inherit allowInner from pending_session_patch or session_scopes (C01)
  base.personal_inner = allowInner;

  return {
    allowInner,
    sanctuaryLocked: !allowInner,
    windowId: tokenState.windowId || '',
    expiresAtMs: tokenState.expiresAtMs || 0,
    toggles: base,
    activeSession: sessionInfo
  };
}

export function getManualToggles(db, opts = {}) {
  return getActiveSessionContext(db, opts).toggles;
}

export function getRopeLineup(db) {
  const defaults = {
    global_base: 'gemini_cat',
    work_research: 'deepseek_whale',
    personal_inner: 'claude_witch'
  };
  const row = db.prepare(`SELECT value_json FROM hub_state WHERE key = 'rope_lineup'`).get();
  if (!row) return defaults;
  try {
    return { ...defaults, ...JSON.parse(row.value_json) };
  } catch {
    return defaults;
  }
}

export function updateRopeLineup(patch = {}) {
  const db = openHubDb();
  try {
    const now = new Date().toISOString();
    const cur = getRopeLineup(db);
    const validMascots = new Set([
      'gemini_cat',
      'deepseek_whale',
      'codex_dragon',
      'claude_witch',
      'gemini_rope',
      'deepseek_hoodie'
    ]);
    for (const k of ['global_base', 'work_research', 'personal_inner']) {
      if (patch[k] && validMascots.has(patch[k])) {
        cur[k] = patch[k];
      }
    }
    db.prepare(`
      INSERT INTO hub_state (key, value_json, updated_at)
      VALUES ('rope_lineup', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(JSON.stringify(cur), now);
    return { ok: true, lineup: cur };
  } finally {
    db.close();
  }
}

export function toggleVaultSwitch({
  vault,
  forceState,
  targetClient = '',
  targetSessionId = ''
} = {}) {
  if (!['global_base', 'work_research', 'personal_inner'].includes(vault)) {
    throw new Error(`Invalid vault: ${vault}`);
  }
  const normTargetClient = String(targetClient || '').trim().toLowerCase();
  const normTargetSid = String(targetSessionId || '').trim();
  const hasExplicitBinding = Boolean(normTargetClient && normTargetSid);

  const db = openHubDb();
  try {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const { toggles, activeSession } = getActiveSessionContext(db);

    let currentVal = Boolean(toggles[vault]);
    if (hasExplicitBinding) {
      const boundRow = db
        .prepare(`SELECT ${vault} FROM session_scopes WHERE session_key = ?`)
        .get(`${normTargetClient}:sid:${normTargetSid}`);
      if (boundRow) currentVal = Boolean(boundRow[vault]);
    }
    const nextVal = typeof forceState === 'boolean' ? forceState : !currentVal;

    // C01: Never create an unbound global pending_session_patch for personal_inner: true!
    if (vault === 'personal_inner' && nextVal === true && !hasExplicitBinding) {
      const err = new Error('启用 personal_inner 必须显式指定 targetClient 与非空 targetSessionId');
      err.statusCode = 400;
      err.code = 'UNBOUND_PERSONAL_INNER_FORBIDDEN';
      throw err;
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      const existingPending = readJsonState(db, 'pending_session_patch', null);

      if (hasExplicitBinding) {
        const expiresAt = nowMs + 90_000;
        const canMergePrev =
          existingPending &&
          existingPending.targetClient === normTargetClient &&
          existingPending.targetSessionId === normTargetSid &&
          typeof existingPending.expiresAt === 'number' &&
          existingPending.expiresAt > nowMs &&
          existingPending.patch &&
          typeof existingPending.patch === 'object';
        const nextPatch = {
          ...(canMergePrev ? existingPending.patch : {}),
          [vault]: nextVal
        };
        writeJsonState(
          db,
          'pending_session_patch',
          {
            targetClient: normTargetClient,
            targetSessionId: normTargetSid,
            expiresAt,
            patch: nextPatch,
            updated_at: now
          },
          now
        );
      } else if (!nextVal && existingPending) {
        // Unbound disable clears matching vault from any staged pending_session_patch
        if (vault === 'personal_inner') {
          db.prepare(`DELETE FROM hub_state WHERE key = 'pending_session_patch'`).run();
        } else if (existingPending.patch && typeof existingPending.patch === 'object') {
          delete existingPending.patch[vault];
          writeJsonState(db, 'pending_session_patch', { ...existingPending, updated_at: now }, now);
        }
      }

      if (!nextVal) {
        // Immediately disable on matching scopes
        let matchingRows = [];
        if (hasExplicitBinding) {
          matchingRows = db
            .prepare(`SELECT session_key, manual_mask FROM session_scopes WHERE session_key = ?`)
            .all(`${normTargetClient}:sid:${normTargetSid}`);
        } else if (normTargetSid) {
          matchingRows = db
            .prepare(`SELECT session_key, manual_mask FROM session_scopes WHERE session_key LIKE ?`)
            .all(`%:sid:${normTargetSid}`);
        } else if (normTargetClient) {
          matchingRows = db
            .prepare(`SELECT session_key, manual_mask FROM session_scopes WHERE client = ?`)
            .all(normTargetClient);
        } else if (vault === 'personal_inner') {
          matchingRows = db
            .prepare(
              `SELECT session_key, manual_mask FROM session_scopes WHERE personal_inner != 0 OR manual_mask LIKE '%personal_inner%'`
            )
            .all();
        } else if (activeSession?.session_key && activeSession.session_key !== 'default:standby') {
          matchingRows = db
            .prepare(`SELECT session_key, manual_mask FROM session_scopes WHERE session_key = ?`)
            .all(activeSession.session_key);
        }

        const updStmt = db.prepare(`
          UPDATE session_scopes
          SET ${vault} = 0, manual_mask = ?, updated_at = ?
          WHERE session_key = ?
        `);
        for (const r of matchingRows) {
          let mask = {};
          try { mask = JSON.parse(r.manual_mask || '{}'); } catch { mask = {}; }
          mask[vault] = false;
          updStmt.run(JSON.stringify(mask), now, r.session_key);
        }
      }

      toggles[vault] = vault === 'personal_inner' ? false : nextVal;

      const activeNames = [];
      if (toggles.global_base) activeNames.push('通用');
      if (toggles.work_research) activeNames.push('科研');
      if (vault === 'personal_inner' && nextVal && hasExplicitBinding) activeNames.push('情感(已定向待命)');

      const modeLabel = activeNames.length
        ? `当前任务开关：${activeNames.join(' + ')}（仅对绑定对话生效，不串其他项目）`
        : '当前对话记忆舱已全部休眠';

      const companionState = {
        current_mode: 'work_code_research',
        manual_inner_unlocked: false,
        session_key: hasExplicitBinding ? `${normTargetClient}:sid:${normTargetSid}` : activeSession.session_key,
        session_label: activeSession.label,
        mode_label: modeLabel,
        vaults: {
          global_base: {
            state: toggles.global_base ? 'active' : 'sleeping_isolated',
            bubble: toggles.global_base ? '本对话已开通用习惯' : 'zzZ 本对话暂停通用'
          },
          work_research: {
            state: toggles.work_research ? 'active' : 'sleeping_isolated',
            bubble: toggles.work_research ? '按项目文件夹自动隔离' : 'zzZ 本对话暂停科研'
          },
          personal_inner: {
            state: 'sleeping_isolated',
            bubble: 'zzZ 已隔离情感记忆'
          },
          raw_archive: {
            state: 'sleeping_isolated',
            bubble: 'zzZ 仅手动搜索备查'
          }
        },
        updated_at: now
      };

      writeJsonState(db, 'companion_state', companionState, now);
      db.exec('COMMIT');

      return {
        ok: true,
        vault,
        stagedState: nextVal,
        targetClient: normTargetClient,
        targetSessionId: normTargetSid,
        toggles,
        activeSession,
        companionState
      };
    } catch (txErr) {
      try { db.exec('ROLLBACK'); } catch {}
      throw txErr;
    }
  } finally {
    db.close();
  }
}

export function autoRouteMemories({
  intent = 'general_chat',
  topic = '',
  cwd = '',
  client = 'gemini',
  session_id = '',
  limitPerVault = 5,
  dedupeMountedAgentsMd = true
} = {}) {
  const db = openHubDb();
  try {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const normClient = String(client || 'gemini').trim().toLowerCase() || 'gemini';
    const normSid = String(session_id || '').trim();
    const hasRealSessionId = Boolean(normSid);

    const safeTopic = redactSecrets(String(topic || '')).slice(0, 120);
    const terms = splitQueryTerms(`${safeTopic} ${cwd}`);
    const desc = resolveSessionDescriptor({ session_id: normSid, client: normClient, cwd, intent });

    db.exec('BEGIN IMMEDIATE');
    try {
      const sessionRow = db.prepare(`SELECT * FROM session_scopes WHERE session_key = ?`).get(desc.session_key);
      let manualMask = {};
      if (sessionRow) {
        try { manualMask = JSON.parse(sessionRow.manual_mask || '{}'); } catch { manualMask = {}; }
      }
      if (!hasRealSessionId) {
        delete manualMask.personal_inner;
      }

      // C01: Consume pending_session_patch ONLY if !expired and explicitly bound to (client, session_id)
      const pending = readJsonState(db, 'pending_session_patch', null);
      if (pending) {
        const expiresAt = typeof pending.expiresAt === 'number' ? pending.expiresAt : 0;
        const expired = !expiresAt || Number.isNaN(expiresAt) || nowMs > expiresAt;
        const pTargetClient = String(pending.targetClient || pending.patch?.targetClient || '').trim().toLowerCase();
        const pTargetSid = String(pending.targetSessionId || pending.patch?.targetSessionId || '').trim();

        if (expired || !pTargetClient || !pTargetSid) {
          db.prepare(`DELETE FROM hub_state WHERE key = 'pending_session_patch'`).run();
        } else if (hasRealSessionId && pTargetClient === normClient && pTargetSid === normSid) {
          const patchValues = pending.patch && typeof pending.patch === 'object' ? pending.patch : pending;
          for (const k of ['global_base', 'work_research', 'personal_inner']) {
            if (typeof patchValues[k] === 'boolean') {
              manualMask[k] = patchValues[k];
            }
          }
          db.prepare(`DELETE FROM hub_state WHERE key = 'pending_session_patch'`).run();
        }
      }

      // C01: Eliminate sticky intra-session leakage via strict per-turn intersection:
      // 1. Require a real non-empty session_id (never unlock or persist personal_inner on shared cwd/intent keys).
      // 2. Require current turn intent to explicitly allow inner vault (work_code_research / general_chat ALWAYS force nextPersonal = false).
      const intentAllowsInner =
        intent === 'personal_emotion_growth' || intent === 'personal_tailored_design';
      const sessionGrantInner =
        typeof manualMask.personal_inner === 'boolean' ? manualMask.personal_inner : true;
      const nextPersonal = Boolean(hasRealSessionId && intentAllowsInner && sessionGrantInner);

      const autoGlobal = true;
      const autoWork =
        intent === 'personal_emotion_growth'
          ? false
          : (
              (sessionRow ? Boolean(sessionRow.work_research) : false) ||
              intent === 'work_code_research' ||
              intent === 'personal_tailored_design'
            );

      const shouldUnlockGlobal = typeof manualMask.global_base === 'boolean' ? manualMask.global_base : autoGlobal;
      const shouldUnlockWork = typeof manualMask.work_research === 'boolean' ? manualMask.work_research : autoWork;
      const shouldUnlockInner = nextPersonal;

      if (!hasRealSessionId) {
        delete manualMask.personal_inner;
      }

      db.prepare(`
        INSERT INTO session_scopes (
          session_key, client, cwd, label, global_base, work_research, personal_inner, manual_mask, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key) DO UPDATE SET
          client = excluded.client,
          cwd = CASE WHEN excluded.cwd != '' THEN excluded.cwd ELSE session_scopes.cwd END,
          label = excluded.label,
          global_base = excluded.global_base,
          work_research = excluded.work_research,
          personal_inner = excluded.personal_inner,
          manual_mask = excluded.manual_mask,
          updated_at = excluded.updated_at
      `).run(
        desc.session_key,
        desc.client,
        desc.cwd,
        desc.label,
        shouldUnlockGlobal ? 1 : 0,
        shouldUnlockWork ? 1 : 0,
        nextPersonal ? 1 : 0,
        JSON.stringify(manualMask),
        now
      );

      writeJsonState(db, 'active_session_meta', {
        session_key: desc.session_key,
        label: redactSecrets(desc.label).slice(0, 120),
        client: desc.client,
        cwd: desc.cwd,
        updated_at: now
      }, now);

      const unlockedVaults = [];
      const isolatedVaults = [];

      if (shouldUnlockGlobal) unlockedVaults.push('global_base');
      else isolatedVaults.push('global_base');

      if (shouldUnlockWork) unlockedVaults.push('work_research');
      else isolatedVaults.push('work_research');

      if (shouldUnlockInner) unlockedVaults.push('personal_inner');
      else isolatedVaults.push('personal_inner');

      const modeLabel = shouldUnlockInner && shouldUnlockWork
        ? `${desc.label} · 三舱协同点亮`
        : shouldUnlockInner
          ? `${desc.label} · 通用 + 情感舱已点亮（科研舱休眠）`
          : shouldUnlockWork
            ? `${desc.label} · 通用 + 科研舱已点亮（情感舱隔离）`
            : `${desc.label} · 仅通用底座常驻（科研与情感均休眠）`;

      const vaultsUi = {
        global_base: {
          state: shouldUnlockGlobal ? 'active' : 'sleeping_isolated',
          bubble: shouldUnlockGlobal ? '本对话已开通用习惯' : 'zzZ 本对话暂停通用'
        },
        work_research: {
          state: shouldUnlockWork ? 'active' : 'sleeping_isolated',
          bubble: shouldUnlockWork ? (desc.cwd ? `已锁定：${desc.cwd.split('/').pop()}` : '按项目独立隔离') : 'zzZ 本对话暂停科研'
        },
        personal_inner: {
          state: shouldUnlockInner ? 'awake_unlocked' : 'sleeping_isolated',
          bubble: shouldUnlockInner ? '仅本对话本轮解锁情感舱' : 'zzZ 已隔离情感记忆'
        },
        raw_archive: {
          state: 'sleeping_isolated',
          bubble: 'zzZ 仅手动搜索备查'
        }
      };

      const resultByVault = {};
      let totalMatched = 0;

      for (const v of unlockedVaults) {
        const rows = db.prepare(`
          SELECT m.id, m.vault, m.category, m.project_scope, m.title, m.content,
                 COALESCE(NULLIF(m.distilled_summary, ''), m.content) AS distilled_summary,
                 m.source_platform, m.source_ref, m.needs_attention, m.privacy_lock, m.updated_at,
                 cn.wing_override AS _cn_wing_override
          FROM memory_items m
          LEFT JOIN capsule_notes cn ON cn.item_key = 'mem:' || m.id
          WHERE m.vault = ? AND m.status = 'active'
        `).all(v);

        // C02: Unified privacy predicate blocks privacy_lock=1 or wing_override='sanctuary' whenever !nextPersonal
        const privacySafeRows = nextPersonal
          ? rows
          : rows.filter((r) => !isMemoryRowPrivate(r, { wing_override: r._cn_wing_override }));

        const scopedRows = v === 'work_research'
          ? privacySafeRows.filter((r) => passesProjectScopeIsolation(r.project_scope, desc.cwd || cwd, topic))
          : (v === 'global_base' && dedupeMountedAgentsMd
              ? privacySafeRows.filter((r) => !isRedundantWithMountedAgentsMd(r, desc.client))
              : privacySafeRows);

        const ranked = scopedRows
          .map((r) => ({ ...r, _score: scoreRelevance(r, terms) }))
          .sort((a, b) => b._score - a._score)
          .slice(0, limitPerVault)
          .map(({ _score, _cn_wing_override, ...clean }) => clean);

        resultByVault[v] = ranked;
        totalMatched += ranked.length;
      }

      // M12: Redact before writing last_topic or routing_logs.query_topic
      const redactedLastTopic = redactSecrets(topic || desc.cwd || intent).slice(0, 120);
      const redactedQueryTopic = redactSecrets(`[${desc.label}] ${redactSecrets(topic || desc.cwd || '').slice(0, 120)}`).slice(0, 120);

      const companionState = {
        current_mode: shouldUnlockInner ? 'personal_emotion_growth' : intent,
        manual_inner_unlocked: Boolean(nextPersonal && manualMask.personal_inner === true),
        session_key: desc.session_key,
        session_label: redactSecrets(desc.label).slice(0, 120),
        mode_label: redactSecrets(modeLabel).slice(0, 160),
        last_topic: redactedLastTopic,
        last_client: desc.client,
        vaults: vaultsUi,
        updated_at: now
      };

      writeJsonState(db, 'companion_state', companionState, now);

      db.prepare(`
        INSERT INTO routing_logs (client, intent_mode, query_topic, unlocked_vaults, isolated_vaults, matched_count, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        desc.client,
        typeof manualMask.personal_inner === 'boolean' ? `session-manual+${intent}` : intent,
        redactedQueryTopic,
        unlockedVaults.join(','),
        isolatedVaults.join(','),
        totalMatched,
        now
      );

      db.exec('COMMIT');

      return {
        session_key: desc.session_key,
        session_label: desc.label,
        intent,
        manual_overrides: manualMask,
        mode_label: modeLabel,
        unlocked_vaults: unlockedVaults,
        isolated_vaults: isolatedVaults,
        memories: resultByVault
      };
    } catch (txErr) {
      try { db.exec('ROLLBACK'); } catch {}
      throw txErr;
    }
  } finally {
    db.close();
  }
}

export function searchHistoryArchive({
  query = '',
  platform = 'all',
  vaultFilter = 'all',
  includePersonalInner = false,
  include_personal_inner = false,
  limit = 12,
  callerAllowInner = false,
  session_id = '',
  client = ''
} = {}) {
  const db = openHubDb();
  try {
    // C02: Never treat request params or global UI toggles as authorization; request params can only narrow caller grant!
    let authorizedInner = Boolean(callerAllowInner === true);
    const normSid = String(session_id || '').trim();
    const normClient = String(client || '').trim().toLowerCase();
    if (!authorizedInner && normSid && normClient) {
      const scopeRow = db
        .prepare(`SELECT personal_inner FROM session_scopes WHERE session_key = ?`)
        .get(`${normClient}:sid:${normSid}`);
      if (scopeRow && Number(scopeRow.personal_inner) === 1) {
        authorizedInner = true;
      }
    }

    const requestedInner = Boolean(
      includePersonalInner === true ||
      include_personal_inner === true ||
      vaultFilter === 'personal_inner'
    );
    const effectiveAllowInner = Boolean(authorizedInner && requestedInner);
    const q = redactSecrets(String(query || '').trim());

    if (vaultFilter === 'personal_inner' && !effectiveAllowInner) {
      return {
        query: q,
        include_personal_inner: false,
        count: 0,
        results: [],
        sessions: []
      };
    }

    const safeLimit = Math.min(Math.max(Number(limit) || 12, 1), 60);
    const params = [];
    const where = [`s.merged_into = ''`];

    if (platform && platform !== 'all') {
      where.push(`s.platform = ?`);
      params.push(platform);
    }

    if (!effectiveAllowInner) {
      where.push(`s.vault_tag != 'personal_inner'`);
      where.push(`COALESCE(s.privacy_lock, 0) = 0`);
      where.push(
        `NOT EXISTS (SELECT 1 FROM capsule_notes cn WHERE cn.item_key = 'sess:' || s.id AND lower(cn.wing_override) = 'sanctuary')`
      );
    }

    if (vaultFilter === 'work_research' || vaultFilter === 'personal_inner' || vaultFilter === 'global_general') {
      where.push(`s.vault_tag = ?`);
      params.push(vaultFilter);
    }

    let rows = [];
    if (q.length >= 3) {
      const escapedFts = `"${q.replace(/"/g, '""')}"`;
      const ftsSql = `
        SELECT s.id, s.platform, s.vault_tag, s.title, s.cwd, s.message_count, s.user_snippet, s.started_at, s.updated_at
        FROM sessions s
        WHERE s.id IN (SELECT session_id FROM sessions_fts WHERE sessions_fts MATCH ?)
        AND ${where.join(' AND ')}
        ORDER BY s.updated_at DESC
        LIMIT ?
      `;
      rows = db.prepare(ftsSql).all(escapedFts, ...params, safeLimit);
    } else if (q.length > 0) {
      const likePat = `%${q}%`;
      const sql = `
        SELECT s.id, s.platform, s.vault_tag, s.title, s.cwd, s.message_count, s.user_snippet, s.started_at, s.updated_at
        FROM sessions s
        WHERE (s.title LIKE ? OR s.searchable_body LIKE ? OR s.cwd LIKE ?)
        AND ${where.join(' AND ')}
        ORDER BY s.updated_at DESC
        LIMIT ?
      `;
      rows = db.prepare(sql).all(likePat, likePat, likePat, ...params, safeLimit);
    } else {
      const sql = `
        SELECT s.id, s.platform, s.vault_tag, s.title, s.cwd, s.message_count, s.user_snippet, s.started_at, s.updated_at
        FROM sessions s
        WHERE ${where.join(' AND ')}
        ORDER BY s.updated_at DESC
        LIMIT ?
      `;
      rows = db.prepare(sql).all(...params, safeLimit);
    }

    if (!effectiveAllowInner && rows.length > 0) {
      const brainRoot = process.env.MUSE_BRAIN_ROOT || '';
      const relaysDir = process.env.MUSE_RELAYS_DIR || '';
      rows = rows.filter((r) => {
        if (r.platform !== 'gemini') return true;
        const cid = String(r.id || '').replace(/^gemini:/, '').toLowerCase();
        if (!isValidCanonicalUuid(cid)) return true;
        return !isConversationOrAncestorPrivate(db, cid, { brainRoot, relaysDir });
      });
    }

    return {
      query: q,
      include_personal_inner: effectiveAllowInner,
      count: rows.length,
      results: rows,
      sessions: rows
    };
  } finally {
    db.close();
  }
}

export function captureMemorySignal({
  vault = 'work_research',
  category = 'habit_rule',
  project_scope = 'global',
  title = '',
  content = '',
  source_platform = 'gemini',
  source_ref = ''
} = {}) {
  if (!['global_base', 'work_research', 'personal_inner'].includes(vault)) {
    throw new Error(`Invalid vault: ${vault}`);
  }
  // M12: Sanitize title, content, source_ref with redactSecrets FIRST before ID hashing or storage
  const cleanTitle = redactSecrets(String(title || '').trim());
  const cleanContent = redactSecrets(String(content || '').trim()).slice(0, 2400);
  const cleanSourceRef = redactSecrets(String(source_ref || '').trim());

  if (!cleanTitle || !cleanContent) {
    throw new Error('Both title and content are required');
  }

  let rawScope = redactSecrets(String(project_scope || '').trim());
  if (rawScope.startsWith('proj:/')) {
    rawScope = `proj:${resolve(rawScope.slice(5)).replace(/\/+$/, '')}`;
  } else if (rawScope.startsWith('/')) {
    rawScope = resolve(rawScope).replace(/\/+$/, '') || '/';
  }
  const normScope = rawScope || 'global';

  // M02: Project-scoped capture ID avoids cross-project collisions while preserving global backward compatibility
  const hashKey = normScope === 'global'
    ? `${vault}:${cleanTitle}`
    : `${vault}:${normScope}:${cleanTitle}`;
  const id = `cap:${createHash('sha1').update(hashKey).digest('hex').slice(0, 14)}`;
  const privacyLock = vault === 'personal_inner' ? 1 : 0;

  const db = openHubDb();
  try {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO memory_items (
        id, vault, category, project_scope, title, content,
        source_platform, source_ref, status, needs_attention, confidence,
        created_at, updated_at, privacy_lock
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, 'high', ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        vault = CASE WHEN memory_items.privacy_lock = 1 THEN 'personal_inner' ELSE excluded.vault END,
        category = excluded.category,
        project_scope = excluded.project_scope,
        title = excluded.title,
        content = excluded.content,
        source_ref = excluded.source_ref,
        privacy_lock = MAX(memory_items.privacy_lock, excluded.privacy_lock),
        updated_at = excluded.updated_at
    `).run(
      id,
      vault,
      category,
      normScope,
      cleanTitle,
      cleanContent,
      source_platform,
      cleanSourceRef,
      now,
      now,
      privacyLock
    );
    const saved = db.prepare(`SELECT vault, privacy_lock, project_scope FROM memory_items WHERE id = ?`).get(id);
    return {
      ok: true,
      id,
      vault: saved?.vault || vault,
      project_scope: saved?.project_scope || normScope,
      privacy_lock: Number(saved?.privacy_lock ?? privacyLock)
    };
  } finally {
    db.close();
  }
}

export function reviewMemoryItem({
  id,
  action,
  targetVault,
  title,
  content,
  callerAllowInner = false
} = {}) {
  const cleanId = String(id || '').trim();
  if (!cleanId) {
    throw createNotFoundOrLockedError();
  }

  const db = openHubDb();
  try {
    const row = db.prepare(`SELECT * FROM memory_items WHERE id = ?`).get(cleanId);
    if (!row) {
      throw createNotFoundOrLockedError();
    }
    const noteRow = db
      .prepare(`SELECT wing_override FROM capsule_notes WHERE item_key = ?`)
      .get(`mem:${cleanId}`);

    // C04: Require callerAllowInner = true whenever target item is private OR move_vault touches personal_inner
    const targetIsPrivate = isMemoryRowPrivate(row, noteRow);
    const moveTouchesInner =
      action === 'move_vault' &&
      (targetVault === 'personal_inner' || row.vault === 'personal_inner');

    if ((targetIsPrivate || moveTouchesInner) && callerAllowInner !== true) {
      throw createNotFoundOrLockedError();
    }

    const now = new Date().toISOString();
    if (action === 'confirm') {
      db.prepare(`UPDATE memory_items SET needs_attention = 0, status = 'active', updated_at = ? WHERE id = ?`).run(
        now,
        cleanId
      );
    } else if (action === 'archive') {
      db.prepare(`UPDATE memory_items SET status = 'archived', needs_attention = 0, updated_at = ? WHERE id = ?`).run(
        now,
        cleanId
      );
    } else if (action === 'restore') {
      db.prepare(`UPDATE memory_items SET status = 'active', updated_at = ? WHERE id = ?`).run(now, cleanId);
    } else if (action === 'move_vault' && ['global_base', 'work_research', 'personal_inner'].includes(targetVault)) {
      const nextLock = targetVault === 'personal_inner' ? 1 : Number(row.privacy_lock) || 0;
      db.prepare(`
        UPDATE memory_items
        SET vault = ?, privacy_lock = ?, needs_attention = 0, updated_at = ?
        WHERE id = ?
      `).run(targetVault, nextLock, now, cleanId);
    } else if (action === 'edit') {
      db.prepare(`
        UPDATE memory_items
        SET title = COALESCE(?, title),
            content = COALESCE(?, content),
            needs_attention = 0,
            updated_at = ?
        WHERE id = ?
      `).run(
        title ? redactSecrets(String(title).trim()) : null,
        content ? redactSecrets(String(content).trim()) : null,
        now,
        cleanId
      );
    } else {
      throw new Error(`Unsupported review action: ${action}`);
    }
    return { ok: true, id: cleanId, action };
  } finally {
    db.close();
  }
}

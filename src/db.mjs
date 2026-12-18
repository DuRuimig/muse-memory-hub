import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = dirname(__dirname);
export const DATA_DIR = join(PROJECT_ROOT, 'data');
export const DB_PATH = join(DATA_DIR, 'memory_hub.sqlite');

export function resolveActiveDbPath(customDbPath = '') {
  return customDbPath || process.env.MUSE_DB_PATH || DB_PATH;
}

export function openHubDb(customDbPath = '') {
  const targetPath = resolveActiveDbPath(customDbPath);
  const targetDir = dirname(targetPath);
  if (!existsSync(targetDir)) {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  }
  const isNew = !existsSync(targetPath);
  const db = new DatabaseSync(targetPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  if (isNew) {
    try { chmodSync(targetPath, 0o600); } catch {}
  }

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS memory_items (
      id TEXT PRIMARY KEY,
      vault TEXT NOT NULL CHECK(vault IN ('global_base', 'work_research', 'personal_inner')),
      category TEXT NOT NULL,
      project_scope TEXT NOT NULL DEFAULT 'global',
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      source_platform TEXT NOT NULL,
      source_ref TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived')),
      needs_attention INTEGER NOT NULL DEFAULT 0,
      confidence TEXT NOT NULL DEFAULT 'high',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      distilled_summary TEXT NOT NULL DEFAULT '',
      key_takeaways_json TEXT NOT NULL DEFAULT '[]',
      truth_files_json TEXT NOT NULL DEFAULT '[]',
      privacy_lock INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_memory_vault_status ON memory_items(vault, status);
    CREATE INDEX IF NOT EXISTS idx_memory_attention ON memory_items(needs_attention);

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      platform TEXT NOT NULL CHECK(platform IN ('codex', 'zcode', 'claude', 'gemini')),
      vault_tag TEXT NOT NULL CHECK(vault_tag IN ('work_research', 'personal_inner', 'global_general')),
      title TEXT NOT NULL,
      cwd TEXT NOT NULL DEFAULT '',
      message_count INTEGER NOT NULL DEFAULT 0,
      user_snippet TEXT NOT NULL DEFAULT '',
      searchable_body TEXT NOT NULL DEFAULT '',
      source_path TEXT NOT NULL DEFAULT '',
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      distilled_summary TEXT NOT NULL DEFAULT '',
      key_takeaways_json TEXT NOT NULL DEFAULT '[]',
      truth_files_json TEXT NOT NULL DEFAULT '[]',
      privacy_lock INTEGER NOT NULL DEFAULT 0,
      parent_session_id TEXT NOT NULL DEFAULT '',
      merged_into TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_platform_time ON sessions(platform, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_vault_time ON sessions(vault_tag, updated_at DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
      session_id UNINDEXED,
      title,
      cwd,
      searchable_body,
      tokenize = 'trigram'
    );

    CREATE TABLE IF NOT EXISTS hub_state (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_scopes (
      session_key TEXT PRIMARY KEY,
      client TEXT NOT NULL DEFAULT 'gemini',
      cwd TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL DEFAULT '',
      global_base INTEGER NOT NULL DEFAULT 1,
      work_research INTEGER NOT NULL DEFAULT 1,
      personal_inner INTEGER NOT NULL DEFAULT 0,
      manual_mask TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS routing_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client TEXT NOT NULL DEFAULT 'ai',
      intent_mode TEXT NOT NULL,
      query_topic TEXT NOT NULL DEFAULT '',
      unlocked_vaults TEXT NOT NULL,
      isolated_vaults TEXT NOT NULL,
      matched_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS capsule_notes (
      item_key TEXT PRIMARY KEY,
      wing_override TEXT DEFAULT '',
      is_starred INTEGER DEFAULT 0,
      marginalia TEXT DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ui_window_tokens (
      token_hash TEXT PRIMARY KEY,
      window_id TEXT NOT NULL,
      allow_inner INTEGER NOT NULL DEFAULT 0,
      expires_ms INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS relay_manifests (
      conversation_id TEXT PRIMARY KEY,
      vault_tag TEXT NOT NULL DEFAULT 'work_research',
      privacy_lock INTEGER NOT NULL DEFAULT 0,
      relay_generation INTEGER NOT NULL DEFAULT 0,
      parent_cid TEXT NOT NULL DEFAULT '',
      ancestors_json TEXT NOT NULL DEFAULT '[]',
      turn_hashes_json TEXT NOT NULL DEFAULT '[]',
      artifacts_json TEXT NOT NULL DEFAULT '[]',
      relay_path TEXT NOT NULL DEFAULT '',
      relay_sha256 TEXT NOT NULL DEFAULT '',
      source_bytes INTEGER NOT NULL DEFAULT 0,
      verified_complete INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS relay_jobs (
      source_cid TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK(status IN ('pending', 'leased', 'completed', 'failed')),
      lease_owner TEXT NOT NULL DEFAULT '',
      lease_expires_ms INTEGER NOT NULL DEFAULT 0,
      child_cid TEXT NOT NULL DEFAULT '',
      child_title TEXT NOT NULL DEFAULT '',
      fill_pct REAL NOT NULL DEFAULT 0,
      relay_path TEXT NOT NULL DEFAULT '',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );
  `);

  const memCols = new Set(db.prepare(`PRAGMA table_info(memory_items)`).all().map((r) => r.name));
  if (!memCols.has('distilled_summary')) db.exec(`ALTER TABLE memory_items ADD COLUMN distilled_summary TEXT NOT NULL DEFAULT ''`);
  if (!memCols.has('key_takeaways_json')) db.exec(`ALTER TABLE memory_items ADD COLUMN key_takeaways_json TEXT NOT NULL DEFAULT '[]'`);
  if (!memCols.has('truth_files_json')) db.exec(`ALTER TABLE memory_items ADD COLUMN truth_files_json TEXT NOT NULL DEFAULT '[]'`);
  if (!memCols.has('privacy_lock')) db.exec(`ALTER TABLE memory_items ADD COLUMN privacy_lock INTEGER NOT NULL DEFAULT 0`);

  const sessCols = new Set(db.prepare(`PRAGMA table_info(sessions)`).all().map((r) => r.name));
  if (!sessCols.has('distilled_summary')) db.exec(`ALTER TABLE sessions ADD COLUMN distilled_summary TEXT NOT NULL DEFAULT ''`);
  if (!sessCols.has('key_takeaways_json')) db.exec(`ALTER TABLE sessions ADD COLUMN key_takeaways_json TEXT NOT NULL DEFAULT '[]'`);
  if (!sessCols.has('truth_files_json')) db.exec(`ALTER TABLE sessions ADD COLUMN truth_files_json TEXT NOT NULL DEFAULT '[]'`);
  if (!sessCols.has('privacy_lock')) db.exec(`ALTER TABLE sessions ADD COLUMN privacy_lock INTEGER NOT NULL DEFAULT 0`);
  if (!sessCols.has('parent_session_id')) db.exec(`ALTER TABLE sessions ADD COLUMN parent_session_id TEXT NOT NULL DEFAULT ''`);
  if (!sessCols.has('merged_into')) db.exec(`ALTER TABLE sessions ADD COLUMN merged_into TEXT NOT NULL DEFAULT ''`);

  // Database-enforced atomic FTS5 synchronization triggers (closes M08)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_sessions_ai AFTER INSERT ON sessions BEGIN
      DELETE FROM sessions_fts WHERE session_id = NEW.id;
      INSERT INTO sessions_fts (session_id, title, cwd, searchable_body)
      SELECT NEW.id, NEW.title, NEW.cwd, NEW.searchable_body
      WHERE NEW.merged_into = '';
    END;

    CREATE TRIGGER IF NOT EXISTS trg_sessions_ad AFTER DELETE ON sessions BEGIN
      DELETE FROM sessions_fts WHERE session_id = OLD.id;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_sessions_au AFTER UPDATE ON sessions BEGIN
      DELETE FROM sessions_fts WHERE session_id = OLD.id;
      INSERT INTO sessions_fts (session_id, title, cwd, searchable_body)
      SELECT NEW.id, NEW.title, NEW.cwd, NEW.searchable_body
      WHERE NEW.merged_into = '';
    END;
  `);

  const existingState = db.prepare(`SELECT value_json FROM hub_state WHERE key = 'companion_state'`).get();
  if (!existingState) {
    const now = new Date().toISOString();
    const initial = {
      current_mode: 'work_code_research',
      mode_label: '科研与工程专注态（私密心绪舱已物理休眠隔离）',
      last_topic: '初始化本地四舱记忆总线',
      vaults: {
        global_base: { state: 'active', bubble: '通用规则常驻' },
        work_research: { state: 'active', bubble: '科研与项目就绪' },
        personal_inner: { state: 'sleeping_isolated', bubble: 'zzZ 隐私隔离中' },
        raw_archive: { state: 'standby', bubble: '四端历史守卫中' }
      },
      updated_at: now
    };
    db.prepare(`INSERT INTO hub_state (key, value_json, updated_at) VALUES ('companion_state', ?, ?)`).run(
      JSON.stringify(initial),
      now
    );
  }

  return db;
}

const SECRET_RULES = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{14,}\b/g, '[REDACTED_KEY]'],
  [/\bAIza[0-9A-Za-z_-]{25,}\b/g, '[REDACTED_GCP_KEY]'],
  [/\bas_sk_[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_KEY]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED_GH_TOKEN]'],
  [/\bgithub_pat_[A-Za-z0-9_]{22,}\b/g, '[REDACTED_GH_PAT]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{14,}\b/g, '[REDACTED_SLACK_TOKEN]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
  [/Bearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{14,}/gi, 'Bearer [REDACTED]'],
  [/(https?:\/\/[^/\s:@]+:)([^@\s/]{4,})(@)/gi, '$1[REDACTED]$3'],
  [
    /("?(?:api_?key|access_?token|refresh_?token|auth_?token|csrf_?token|client_?secret|secret|password|passwd)"?\s*[:=]\s*["'])(?!\[REDACTED\])[^"'\n]{5,}(["'])/gi,
    '$1[REDACTED]$2'
  ],
  [
    /\b((?:api_?key|access_?token|refresh_?token|auth_?token|csrf_?token|client_?secret|secret|password|passwd)\s*=\s*)(?!\[REDACTED\])([^\s"'&;]{6,})/gi,
    '$1[REDACTED]'
  ]
];

export function redactSecretsWithCount(text) {
  if (text === null || text === undefined) return { text: '', count: 0 };
  let out = String(text);
  if (!out) return { text: '', count: 0 };
  let count = 0;
  for (const [regex, replacement] of SECRET_RULES) {
    out = out.replace(regex, (...args) => {
      count += 1;
      if (typeof replacement === 'string') {
        return replacement
          .replace('$1', args[1] ?? '')
          .replace('$2', args[2] ?? '')
          .replace('$3', args[3] ?? '');
      }
      return '[REDACTED]';
    });
  }
  return { text: out, count };
}

export function redactSecrets(text) {
  return redactSecretsWithCount(text).text;
}

export function classifyVaultByContentAndPath(text = '', cwd = '', title = '') {
  const sample = `${title}\n${cwd}\n${String(text || '').slice(0, 6000)}`;
  const workScore =
    (sample.match(
      /SCI-Skills|Warp|mesh|panel|stitch|geometry|三维重建|3dgs|nerf|回归分析|方差分析|pdflatex|bibtex|tabularx|CUDA|GPU|benchmark|ablation|git\s|npm\s|python3?|sqlite|MCP|代码|编程|报错|调试|bug|脚本|函数|接口|编译|终端|命令行|数据库|算法|论文|复现|基线|消融|实验|数据集|训练|微调|定理|证明|矩阵|微积分|线性代数|概率论|推导|公式|LaTeX|服务器|显卡|算力|前端|后端|组件|部署|重构|架构/gi
    ) || []).length * 2 +
    (/\/train|\/muse-memory-hub|\/ai-memory-hub|\/olympus|\.py\b|\.ts\b|\.js\b|\.mjs\b|\.swift\b|\.rs\b|\.go\b|\.c\b|\.cpp\b|\.tex\b/i.test(
      cwd + ' ' + title
    )
      ? 4
      : 0);

  const cleanedForInner = sample.replace(/情绪标签|情感标签|情绪分类|情感分类|情感分析|情绪识别/g, '');
  const innerScore =
    (cleanedForInner.match(
      /亲密关系|伴侣|依恋|情感咨询|情感困扰|分手|暧昧|心动|安全感|情绪内耗|焦虑|自我接纳|原生家庭|个人成长|人格吸引|个人\s*IP|内心|委屈|冷战|共同成长|恋情/gi
    ) || []).length * 3 +
    (/亲密关系|依恋模式|心理日记|情感咨询/i.test(cwd + ' ' + title) ? 6 : 0);

  if (innerScore >= 3 && innerScore > workScore) {
    return 'personal_inner';
  }
  if (workScore >= 2) {
    return 'work_research';
  }
  return 'global_general';
}

/**
 * Idempotent, transactional database migration & FTS5 repair (closes M08, M12, C01 stale patches, C02/C10 privacy locks).
 * Returns anonymized counts only (never leaks sensitive content).
 */
export function runDatabaseIntegrityMigration(db) {
  let redactedRows = 0;
  let privacyLockedItems = 0;
  let privacyLockedSessions = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    // 1. Invalidate any legacy unbound pending_session_patch & stale sticky personal_inner scopes (C01)
    db.prepare(`DELETE FROM hub_state WHERE key = 'pending_session_patch'`).run();
    db.prepare(`UPDATE session_scopes SET personal_inner = 0, manual_mask = '{}' WHERE personal_inner != 0 OR manual_mask LIKE '%personal_inner%'`).run();

    // 2. Enforce monotonic privacy_lock & synchronize manual wing_override='sanctuary' into base tables (C02, C10)
    const sanctNotes = db
      .prepare(`SELECT item_key FROM capsule_notes WHERE lower(wing_override) = 'sanctuary'`)
      .all()
      .map((r) => String(r.item_key || ''));

    for (const ik of sanctNotes) {
      if (ik.startsWith('mem:')) {
        db.prepare(`UPDATE memory_items SET vault = 'personal_inner', privacy_lock = 1 WHERE id = ?`).run(ik.slice(4));
      } else if (ik.startsWith('sess:')) {
        db.prepare(`UPDATE sessions SET vault_tag = 'personal_inner', privacy_lock = 1 WHERE id = ?`).run(ik.slice(5));
      }
    }
    privacyLockedItems = db
      .prepare(`UPDATE memory_items SET privacy_lock = 1 WHERE vault = 'personal_inner' AND privacy_lock = 0`)
      .run().changes;
    privacyLockedSessions = db
      .prepare(`UPDATE sessions SET privacy_lock = 1 WHERE vault_tag = 'personal_inner' AND privacy_lock = 0`)
      .run().changes;

    // 3. Sanitize all stored & derived text columns via canonical redactSecrets (M12)
    const memRows = db.prepare(`SELECT id, title, content, distilled_summary, key_takeaways_json FROM memory_items`).all();
    const updMem = db.prepare(`UPDATE memory_items SET title = ?, content = ?, distilled_summary = ?, key_takeaways_json = ? WHERE id = ?`);
    for (const r of memRows) {
      const t = redactSecrets(r.title);
      const c = redactSecrets(r.content);
      const d = redactSecrets(r.distilled_summary);
      const k = redactSecrets(r.key_takeaways_json);
      if (t !== r.title || c !== r.content || d !== r.distilled_summary || k !== r.key_takeaways_json) {
        updMem.run(t, c, d, k, r.id);
        redactedRows += 1;
      }
    }

    const sessRows = db.prepare(`SELECT id, title, user_snippet, searchable_body, distilled_summary, key_takeaways_json FROM sessions`).all();
    const updSess = db.prepare(`UPDATE sessions SET title = ?, user_snippet = ?, searchable_body = ?, distilled_summary = ?, key_takeaways_json = ? WHERE id = ?`);
    for (const s of sessRows) {
      const t = redactSecrets(s.title);
      const u = redactSecrets(s.user_snippet);
      const b = redactSecrets(s.searchable_body);
      const d = redactSecrets(s.distilled_summary);
      const k = redactSecrets(s.key_takeaways_json);
      if (t !== s.title || u !== s.user_snippet || b !== s.searchable_body || d !== s.distilled_summary || k !== s.key_takeaways_json) {
        updSess.run(t, u, b, d, k, s.id);
        redactedRows += 1;
      }
    }

    const noteRows = db.prepare(`SELECT item_key, marginalia FROM capsule_notes WHERE marginalia != ''`).all();
    const updNote = db.prepare(`UPDATE capsule_notes SET marginalia = ? WHERE item_key = ?`);
    for (const n of noteRows) {
      const m = redactSecrets(n.marginalia);
      if (m !== n.marginalia) {
        updNote.run(m, n.item_key);
        redactedRows += 1;
      }
    }

    const logRows = db.prepare(`SELECT id, query_topic FROM routing_logs WHERE query_topic != ''`).all();
    const updLog = db.prepare(`UPDATE routing_logs SET query_topic = ? WHERE id = ?`);
    for (const l of logRows) {
      const q = redactSecrets(l.query_topic).slice(0, 120);
      if (q !== l.query_topic) {
        updLog.run(q, l.id);
        redactedRows += 1;
      }
    }

    const comp = db.prepare(`SELECT value_json FROM hub_state WHERE key = 'companion_state'`).get();
    if (comp?.value_json) {
      const cleanComp = redactSecrets(comp.value_json);
      if (cleanComp !== comp.value_json) {
        db.prepare(`UPDATE hub_state SET value_json = ? WHERE key = 'companion_state'`).run(cleanComp);
        redactedRows += 1;
      }
    }

    // 4. Rebuild sessions_fts strictly from active (non-merged) sessions (closes 71 orphan FTS rows in M08)
    db.exec(`DELETE FROM sessions_fts`);
    db.exec(`
      INSERT INTO sessions_fts (session_id, title, cwd, searchable_body)
      SELECT id, title, cwd, searchable_body
      FROM sessions
      WHERE merged_into = ''
    `);

    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }

  const orphanFtsCount = db
    .prepare(`SELECT COUNT(*) AS c FROM sessions_fts WHERE session_id NOT IN (SELECT id FROM sessions WHERE merged_into = '')`)
    .get().c;
  const missingFtsCount = db
    .prepare(`SELECT COUNT(*) AS c FROM sessions WHERE merged_into = '' AND id NOT IN (SELECT session_id FROM sessions_fts)`)
    .get().c;
  const duplicateFtsCount = db
    .prepare(`SELECT COUNT(*) AS c FROM (SELECT session_id FROM sessions_fts GROUP BY session_id HAVING COUNT(*) > 1)`)
    .get().c;

  return {
    ok: orphanFtsCount === 0 && missingFtsCount === 0 && duplicateFtsCount === 0,
    orphanFtsCount,
    missingFtsCount,
    duplicateFtsCount,
    redactedRows,
    privacyLockedItems,
    privacyLockedSessions
  };
}

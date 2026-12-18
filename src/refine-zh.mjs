import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openHubDb, PROJECT_ROOT, redactSecrets } from './db.mjs';

const DEFAULT_LOCAL_SEEDS_PATH = join(PROJECT_ROOT, 'config', 'seeds.local.json');
const VALID_SEED_VAULTS = new Set(['global_base', 'work_research', 'personal_inner']);

function loadOptionalLocalSeeds() {
  const targetPath = process.env.MUSE_SEEDS_PATH
    ? resolve(process.env.MUSE_SEEDS_PATH)
    : DEFAULT_LOCAL_SEEDS_PATH;
  if (!existsSync(targetPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(targetPath, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.seeds) ? parsed.seeds : []);
    return list.filter(
      (item) =>
        item &&
        typeof item === 'object' &&
        typeof item.id === 'string' &&
        item.id.trim() &&
        VALID_SEED_VAULTS.has(String(item.vault || '').trim()) &&
        typeof item.title === 'string' &&
        item.title.trim() &&
        typeof item.content === 'string' &&
        item.content.trim()
    );
  } catch {
    return [];
  }
}

/**
 * Curated Chinese refinement & strict workspace isolation loader.
 * Public repository ships zero personal project or infrastructure seeds;
 * custom user seed cards can be supplied optionally via `config/seeds.local.json`
 * (see `config/seeds.example.json` for schema).
 */
export function applyChineseRefinementAndProjectIsolation({ callerAllowInner = false } = {}) {
  const db = openHubDb();
  const now = new Date().toISOString();

  try {
    db.exec('BEGIN IMMEDIATE');

    const blRow = db.prepare(`SELECT value_json FROM hub_state WHERE key = 'pruned_memory_blacklist_v1'`).get();
    let blacklistedMemIds = new Set();
    if (blRow?.value_json) {
      try {
        const parsed = JSON.parse(blRow.value_json);
        blacklistedMemIds = new Set(parsed.memory_items || []);
      } catch {}
    }

    // C09: Only remove auto-imported rules owned by the importer; NEVER delete user-captured cap:* or note:* items!
    db.prepare(`DELETE FROM memory_items WHERE id LIKE 'zcode-mem:%' OR id LIKE 'codex-mem:%'`).run();

    // C09: Only clear needs_attention on obsolete archived obs-global:* duplicates (never blanket-reset the table!)
    db.prepare(`
      UPDATE memory_items
      SET needs_attention = 0, updated_at = ?
      WHERE status = 'archived' AND id LIKE 'obs-global:%' AND needs_attention != 0
    `).run(now);

    const upsertStmt = db.prepare(`
      INSERT INTO memory_items (
        id, vault, category, project_scope, title, content,
        source_platform, source_ref, status, needs_attention, confidence,
        created_at, updated_at, privacy_lock
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, 'high', ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        vault = CASE
          WHEN memory_items.privacy_lock = 1 OR memory_items.vault = 'personal_inner' THEN 'personal_inner'
          ELSE excluded.vault
        END,
        privacy_lock = CASE
          WHEN memory_items.privacy_lock = 1 OR memory_items.vault = 'personal_inner' OR excluded.vault = 'personal_inner' THEN 1
          ELSE 0
        END,
        category = excluded.category,
        project_scope = excluded.project_scope,
        title = excluded.title,
        content = excluded.content,
        needs_attention = 0,
        updated_at = excluded.updated_at
    `);

    const upsert = (id, vault, category, projectScope, title, content, sourcePlatform, sourceRef, createdAt, updatedAt) => {
      if (blacklistedMemIds.has(id)) return;
      const privacyLock = vault === 'personal_inner' ? 1 : 0;
      upsertStmt.run(
        id,
        vault,
        category,
        projectScope,
        redactSecrets(title),
        redactSecrets(content),
        sourcePlatform,
        redactSecrets(sourceRef),
        createdAt,
        updatedAt,
        privacyLock
      );
    };

    // Generic non-personal formatting preference card
    upsert(
      'clean:global-tex-stepwise',
      'global_base',
      'teaching_pref',
      'global',
      '数学公式与讲解节奏：标准 TeX + 小步分段推进',
      [
        '1. 数学公式统一使用干净的标准 LaTeX/TeX 格式（避免容易渲染乱码的复杂嵌套花括号或纯文本乱写符号）。',
        '2. 拒绝一次性倾倒长篇大论让人脑子混乱：每次只推进一个清晰的小模块，出现新符号时先用一句白话说明含义，确认消化后再往下讲。',
        '3. 注：直觉类比仅在接触陌生工程领域且需要建立初印象时按需辅助，不作为全局刻板标签。'
      ].join('\n'),
      'hub',
      'builtin:tex-and-pacing',
      now,
      now
    );

    // Optional user-defined local seeds from config/seeds.local.json (gitignored)
    const localSeeds = loadOptionalLocalSeeds();
    for (const seed of localSeeds) {
      upsert(
        seed.id.trim(),
        seed.vault.trim(),
        String(seed.category || 'project_state').trim(),
        String(seed.project_scope || 'global').trim(),
        seed.title.trim(),
        seed.content.trim(),
        String(seed.source_platform || 'hub').trim(),
        String(seed.source_ref || 'config/seeds.local.json').trim(),
        now,
        now
      );
    }

    db.exec('COMMIT');
    const counts = callerAllowInner
      ? db.prepare(`SELECT vault, COUNT(*) AS c FROM memory_items WHERE status = 'active' GROUP BY vault`).all()
      : db
          .prepare(
            `SELECT vault, COUNT(*) AS c
             FROM memory_items
             WHERE status = 'active' AND vault != 'personal_inner' AND COALESCE(privacy_lock, 0) = 0
             GROUP BY vault`
          )
          .all();
    return { ok: true, localSeedsLoaded: localSeeds.length, counts };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(JSON.stringify(applyChineseRefinementAndProjectIsolation(), null, 2));
}

import { DatabaseSync } from 'node:sqlite';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { zstdDecompressSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { classifyVaultByContentAndPath, openHubDb, redactSecrets } from './db.mjs';
import { resolveObsidianDirs } from './muse-config.mjs';
import { applyChineseRefinementAndProjectIsolation } from './refine-zh.mjs';

const HOME = homedir();
const BATCH_SIZE = 50;
const MAX_JSONL_FILE_BYTES = 64 * 1024 * 1024; // 64 MiB uncompressed JSONL safety ceiling
const MAX_ZST_COMPRESSED_BYTES = 16 * 1024 * 1024; // 16 MiB compressed .zst ceiling (M09)
const MAX_ZST_DECOMPRESSED_BYTES = 32 * 1024 * 1024; // 32 MiB maxOutputLength bomb guard (M09)
const MAX_LINE_BYTES = 2 * 1024 * 1024; // 2 MiB max line cap (M09)
const MAX_MD_FILE_BYTES = 4 * 1024 * 1024; // 4 MiB markdown file cap

function makeId(prefix, key) {
  return `${prefix}:${createHash('sha1').update(String(key)).digest('hex').slice(0, 14)}`;
}

function walkFiles(dir, predicate, out = []) {
  if (!existsSync(dir)) return out;
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      walkFiles(full, predicate, out);
    } else if (ent.isFile() && predicate(full, ent.name)) {
      out.push(full);
    }
  }
  return out;
}

function parseFrontmatter(md) {
  const match = md.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) return { meta: {}, body: md.trim() };
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (kv) meta[kv[1].trim()] = kv[2].trim();
  }
  return { meta, body: match[2].trim() };
}

function extractMarkdownSections(md, headingPrefix = '### ') {
  const lines = md.split(/\r?\n/);
  const sections = [];
  let curTitle = null;
  let curLines = [];
  for (const line of lines) {
    if (line.startsWith(headingPrefix)) {
      if (curTitle && curLines.length) {
        sections.push({ title: curTitle, body: curLines.join('\n').trim() });
      }
      curTitle = line.slice(headingPrefix.length).trim();
      curLines = [];
    } else if (line.startsWith('## ') && curTitle) {
      sections.push({ title: curTitle, body: curLines.join('\n').trim() });
      curTitle = null;
      curLines = [];
    } else if (curTitle) {
      curLines.push(line);
    }
  }
  if (curTitle && curLines.length) {
    sections.push({ title: curTitle, body: curLines.join('\n').trim() });
  }
  return sections;
}

function stripSystemNoise(text) {
  if (!text) return '';
  // M12: Redact secrets FIRST on raw text before extracting or slicing snippets/titles
  let t = redactSecrets(String(text));
  const reqMatch = t.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (reqMatch) t = reqMatch[1];
  if (t.includes('## My request:')) {
    t = t.split('## My request:').at(-1);
  }
  if (/AGENTS\.md instructions|<environment_context>|<identity>|You are Antigravity/i.test(t) && t.length > 1200) {
    return '';
  }
  t = t
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, ' ')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, ' ');
  return redactSecrets(t).replace(/\s+/g, ' ').trim();
}

function safeReadUtf8Bounded(filePath, maxBytes = MAX_MD_FILE_BYTES) {
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
  try {
    return redactSecrets(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Chunked UTF-8 JSONL streamer using StringDecoder('utf8') with pre-read statSync size check
 * and strict 2 MiB per-line cap so multibyte characters never corrupt and huge lines never OOM (M09).
 */
export function streamJsonlLinesSync(
  filePath,
  onLine,
  { maxFileBytes = MAX_JSONL_FILE_BYTES, maxLineBytes = MAX_LINE_BYTES } = {}
) {
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return { ok: false, reason: 'stat_failed', linesProcessed: 0, mtimeIso: '' };
  }
  if (!st.isFile() || st.size <= 0) {
    return { ok: false, reason: 'empty_or_not_file', linesProcessed: 0, mtimeIso: '' };
  }
  if (maxFileBytes > 0 && st.size > maxFileBytes) {
    return { ok: false, reason: 'file_too_large', linesProcessed: 0, mtimeIso: st.mtime.toISOString() };
  }

  const fd = openSync(filePath, 'r');
  const chunkSize = 64 * 1024;
  const buf = Buffer.allocUnsafe(chunkSize);
  const decoder = new StringDecoder('utf8');
  let leftover = '';
  let leftoverBytes = 0;
  let discardingOversizedLine = false;
  let linesProcessed = 0;

  try {
    while (true) {
      const bytesRead = readSync(fd, buf, 0, chunkSize, null);
      if (bytesRead <= 0) break;
      let chunkStr = decoder.write(buf.subarray(0, bytesRead));

      while (chunkStr.length > 0) {
        const nlIdx = chunkStr.indexOf('\n');
        if (discardingOversizedLine) {
          if (nlIdx === -1) {
            chunkStr = '';
          } else {
            discardingOversizedLine = false;
            leftover = '';
            leftoverBytes = 0;
            chunkStr = chunkStr.slice(nlIdx + 1);
          }
          continue;
        }

        if (nlIdx === -1) {
          const chunkBytes = Buffer.byteLength(chunkStr, 'utf8');
          if (leftoverBytes + chunkBytes > maxLineBytes) {
            leftover = '';
            leftoverBytes = 0;
            discardingOversizedLine = true;
          } else {
            leftover += chunkStr;
            leftoverBytes += chunkBytes;
          }
          chunkStr = '';
        } else {
          const piece = chunkStr.slice(0, nlIdx);
          chunkStr = chunkStr.slice(nlIdx + 1);
          const pieceBytes = Buffer.byteLength(piece, 'utf8');
          if (leftoverBytes + pieceBytes <= maxLineBytes) {
            const fullLine = (leftover + piece).replace(/\r$/, '');
            leftover = '';
            leftoverBytes = 0;
            if (fullLine) {
              onLine(fullLine, linesProcessed);
              linesProcessed += 1;
            }
          } else {
            leftover = '';
            leftoverBytes = 0;
          }
        }
      }
    }

    const tailFlush = decoder.end();
    if (!discardingOversizedLine) {
      const tailBytes = Buffer.byteLength(tailFlush, 'utf8');
      if (leftoverBytes + tailBytes <= maxLineBytes) {
        const tail = (leftover + tailFlush).replace(/\r$/, '');
        if (tail) {
          onLine(tail, linesProcessed);
          linesProcessed += 1;
        }
      }
    }
  } finally {
    closeSync(fd);
  }

  return { ok: true, linesProcessed, mtimeIso: st.mtime.toISOString() };
}

/**
 * Bounded .zst JSONL reader: rejects compressed > 16 MiB before reading and caps decompression at 32 MiB (M09).
 */
export function streamZstJsonlLinesSync(
  filePath,
  onLine,
  {
    maxCompressedBytes = MAX_ZST_COMPRESSED_BYTES,
    maxOutputLength = MAX_ZST_DECOMPRESSED_BYTES,
    maxLineBytes = MAX_LINE_BYTES
  } = {}
) {
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return { ok: false, reason: 'stat_failed', linesProcessed: 0, mtimeIso: '' };
  }
  if (!st.isFile() || st.size <= 0 || st.size > maxCompressedBytes) {
    return { ok: false, reason: 'compressed_size_rejected', linesProcessed: 0, mtimeIso: '' };
  }

  let decompressed;
  try {
    const compressedBuf = readFileSync(filePath);
    decompressed = zstdDecompressSync(compressedBuf, { maxOutputLength });
  } catch {
    return { ok: false, reason: 'decompress_failed', linesProcessed: 0, mtimeIso: '' };
  }

  let start = 0;
  let linesProcessed = 0;
  while (start < decompressed.length) {
    const nl = decompressed.indexOf(0x0a, start);
    const end = nl === -1 ? decompressed.length : nl;
    let sliceEnd = end;
    if (sliceEnd > start && decompressed[sliceEnd - 1] === 0x0d) {
      sliceEnd -= 1;
    }
    const lineLen = sliceEnd - start;
    if (lineLen > 0 && lineLen <= maxLineBytes) {
      const lineStr = decompressed.subarray(start, sliceEnd).toString('utf8');
      onLine(lineStr, linesProcessed);
      linesProcessed += 1;
    }
    if (nl === -1) break;
    start = nl + 1;
  }

  return { ok: true, linesProcessed, mtimeIso: st.mtime.toISOString() };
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
      try {
        return decodeURIComponent(m[1]);
      } catch {
        return m[1];
      }
    }
  }
  return '';
}

function isSystemSubagentPrompt(text = '') {
  const t = String(text || '').trim();
  if (!t) return false;
  return /^(?:You are performing a\b|You are a subagent\b|You are \*\*Engineer\b|你现在是子代理)/i.test(t);
}

function loadBlacklistFromDb() {
  const db = openHubDb();
  try {
    const blRow = db.prepare(`SELECT value_json FROM hub_state WHERE key = 'pruned_memory_blacklist_v1'`).get();
    const memSet = new Set();
    const sessSet = new Set();
    const rawSessEntries = [];
    if (blRow?.value_json) {
      try {
        const parsed = JSON.parse(blRow.value_json);
        for (const mid of parsed.memory_items || []) {
          const clean = String(mid || '').trim();
          if (clean) memSet.add(clean);
        }
        for (const sid of parsed.sessions || []) {
          const clean = String(sid || '').trim();
          if (clean) {
            rawSessEntries.push(clean);
            sessSet.add(clean);
            sessSet.add(clean.toLowerCase());
          }
        }
      } catch {}
    }
    return { memSet, sessSet, rawSessEntries };
  } finally {
    db.close();
  }
}

function isSessionBlacklisted(sessSet, platform, rawId) {
  const raw = String(rawId || '').trim();
  if (!raw) return true;
  const rawLower = raw.toLowerCase();
  const prefixed = `${platform}:${raw}`;
  const prefixedLower = `${platform}:${rawLower}`;
  return (
    sessSet.has(raw) ||
    sessSet.has(rawLower) ||
    sessSet.has(prefixed) ||
    sessSet.has(prefixedLower)
  );
}

function commitMemoryBatch(batch) {
  if (!batch.length) return;
  const db = openHubDb();
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const stmt = db.prepare(`
        INSERT INTO memory_items (
          id, vault, category, project_scope, title, content,
          source_platform, source_ref, status, needs_attention, confidence,
          created_at, updated_at, privacy_lock
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          vault = CASE
            WHEN memory_items.privacy_lock = 1 OR memory_items.vault = 'personal_inner' THEN 'personal_inner'
            ELSE excluded.vault
          END,
          privacy_lock = CASE
            WHEN memory_items.privacy_lock = 1 OR memory_items.vault = 'personal_inner' OR excluded.vault = 'personal_inner' THEN 1
            ELSE 0
          END,
          title = excluded.title,
          content = excluded.content,
          source_ref = excluded.source_ref,
          updated_at = excluded.updated_at
        WHERE memory_items.id NOT LIKE 'cap:%'
          AND memory_items.id NOT LIKE 'note:%'
          AND memory_items.category != 'handwritten_note'
      `);
      for (const r of batch) {
        stmt.run(
          r.id,
          r.vault,
          r.category,
          r.project_scope,
          r.title,
          r.content,
          r.source_platform,
          r.source_ref,
          r.needs_attention,
          r.confidence,
          r.created_at,
          r.updated_at,
          r.privacy_lock
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  } finally {
    db.close();
  }
}

function commitSessionBatch(batch) {
  if (!batch.length) return;
  const db = openHubDb();
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const stmt = db.prepare(`
        INSERT INTO sessions (
          id, platform, vault_tag, title, cwd, message_count,
          user_snippet, searchable_body, source_path, started_at, updated_at, privacy_lock
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          vault_tag = CASE
            WHEN sessions.privacy_lock = 1 OR sessions.vault_tag = 'personal_inner' OR excluded.vault_tag = 'personal_inner' THEN 'personal_inner'
            WHEN sessions.distilled_summary != '' THEN sessions.vault_tag
            ELSE excluded.vault_tag
          END,
          privacy_lock = CASE
            WHEN sessions.privacy_lock = 1 OR sessions.vault_tag = 'personal_inner' OR excluded.vault_tag = 'personal_inner' THEN 1
            ELSE 0
          END,
          title = CASE
            WHEN sessions.distilled_summary != '' AND sessions.title != '' THEN sessions.title
            ELSE excluded.title
          END,
          cwd = CASE
            WHEN excluded.cwd != '' THEN excluded.cwd
            ELSE sessions.cwd
          END,
          message_count = MAX(sessions.message_count, excluded.message_count),
          user_snippet = CASE
            WHEN sessions.distilled_summary != '' AND sessions.user_snippet != '' THEN sessions.user_snippet
            ELSE excluded.user_snippet
          END,
          searchable_body = excluded.searchable_body,
          source_path = CASE
            WHEN excluded.source_path != '' THEN excluded.source_path
            ELSE sessions.source_path
          END,
          updated_at = excluded.updated_at,
          merged_into = sessions.merged_into
      `);
      for (const s of batch) {
        stmt.run(
          s.id,
          s.platform,
          s.vault_tag,
          s.title,
          s.cwd,
          s.message_count,
          s.user_snippet,
          s.searchable_body,
          s.source_path,
          s.started_at,
          s.updated_at,
          s.privacy_lock
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  } finally {
    db.close();
  }
}

function purgeIdsInShortBatches(table, idColumn, ids) {
  const list = [...ids].filter(Boolean);
  if (!list.length) return;
  for (let i = 0; i < list.length; i += BATCH_SIZE) {
    const slice = list.slice(i, i + BATCH_SIZE);
    const db = openHubDb();
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        const delStmt = db.prepare(`DELETE FROM ${table} WHERE ${idColumn} = ?`);
        for (const item of slice) delStmt.run(item);
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        throw err;
      }
    } finally {
      db.close();
    }
  }
}

export function runFullIngest({ callerAllowInner = false, homeDir = HOME, obsidianDirs = null } = {}) {
  const t0 = Date.now();
  const nowIso = new Date().toISOString();

  // M07: Load blacklist BEFORE scanning/inserting (outside any write transaction)
  const blacklist = loadBlacklistFromDb();

  const memoryQueue = [];
  const sessionQueue = [];
  let publicMemoriesUpserted = 0;
  let allMemoriesUpserted = 0;

  const enqueueMemory = (rec) => {
    if (!rec?.id || rec.id.startsWith('cap:') || rec.id.startsWith('note:')) return;
    if (blacklist.memSet.has(rec.id)) return;
    const cleanTitle = redactSecrets(rec.title);
    const cleanContent = redactSecrets(rec.content);
    const cleanSourceRef = redactSecrets(rec.source_ref || '');
    const privacyLock = rec.vault === 'personal_inner' ? 1 : 0;
    memoryQueue.push({
      ...rec,
      title: cleanTitle,
      content: cleanContent,
      source_ref: cleanSourceRef,
      privacy_lock: privacyLock
    });
    allMemoriesUpserted += 1;
    if (rec.vault !== 'personal_inner' && privacyLock === 0) {
      publicMemoriesUpserted += 1;
    }
    if (memoryQueue.length >= BATCH_SIZE) {
      commitMemoryBatch(memoryQueue.splice(0, BATCH_SIZE));
    }
  };

  const enqueueSession = (rec) => {
    if (!rec?.id) return;
    const cleanTitle = redactSecrets(rec.title);
    const cleanSnippet = redactSecrets(rec.user_snippet);
    const cleanBody = redactSecrets(rec.searchable_body);
    const cleanSourcePath = redactSecrets(rec.source_path || '');
    const privacyLock = rec.vault_tag === 'personal_inner' ? 1 : 0;
    sessionQueue.push({
      ...rec,
      title: cleanTitle,
      user_snippet: cleanSnippet,
      searchable_body: cleanBody,
      source_path: cleanSourcePath,
      privacy_lock: privacyLock
    });
    if (sessionQueue.length >= BATCH_SIZE) {
      commitSessionBatch(sessionQueue.splice(0, BATCH_SIZE));
    }
  };

  // =========================================================================
  // 1. Ingest Optional Configured Markdown / Obsidian Knowledge Directories
  //    (Configured via MUSE_OBSIDIAN_DIRS or config/muse.config.local.json; default: []!)
  // =========================================================================
  const configuredObsidianDirs = resolveObsidianDirs({ homeDir, explicitDirs: obsidianDirs });
  for (const dirEntry of configuredObsidianDirs) {
    if (!existsSync(dirEntry.path)) continue;
    const mdFiles = walkFiles(dirEntry.path, (_, name) => name.endsWith('.md')).slice(0, 40);
    for (const full of mdFiles) {
      const cleanRaw = safeReadUtf8Bounded(full);
      if (!cleanRaw) continue;
      const { body } = parseFrontmatter(cleanRaw);
      if (!body.trim()) continue;
      const fileStem = redactSecrets(basename(full, '.md'));
      const isGlobalModelFile = /^(global[-_ ]?user[-_ ]?model|全局用户模型|全局偏好模型)$/i.test(fileStem);

      if (isGlobalModelFile || dirEntry.defaultVault === 'global_base') {
        const secs = extractMarkdownSections(body, '### ');
        const items = secs.length > 0 ? secs : [{ title: fileStem, body: body.slice(0, 1800) }];
        for (const sec of items) {
          enqueueMemory({
            id: makeId('obs-global', `${fileStem}:${sec.title}`),
            vault: 'global_base',
            category: 'habit_rule',
            project_scope: 'global',
            title: sec.title,
            content: sec.body,
            source_platform: 'obsidian',
            source_ref: full,
            needs_attention: 0,
            confidence: 'high',
            created_at: nowIso,
            updated_at: nowIso
          });
        }
        continue;
      }

      const sections = extractMarkdownSections(body, '### ');
      if (sections.length === 0 && body.trim().length >= 20) {
        sections.push({ title: `${fileStem}核心笔记`, body: body.slice(0, 1800) });
      }
      const topLevelMatch = body.match(/## 已确认规则\s+([\s\S]*?)(?=\n### |\n## |$)/);
      if (topLevelMatch && topLevelMatch[1].trim().length > 30) {
        sections.unshift({
          title: `${fileStem}基础准则`,
          body: topLevelMatch[1].trim()
        });
      }

      for (const sec of sections) {
        let vault =
          dirEntry.defaultVault === 'personal_inner' || dirEntry.defaultVault === 'work_research'
            ? dirEntry.defaultVault
            : 'work_research';
        let scope = dirEntry.scopePrefix ? `${dirEntry.scopePrefix}:${fileStem}` : fileStem;

        if (
          vault !== 'personal_inner' &&
          (classifyVaultByContentAndPath(`${sec.title}\n${sec.body}`, full, fileStem) === 'personal_inner' ||
            /个人\s*IP|人格吸引|亲密关系|依恋|伴侣|心理复盘/.test(`${fileStem} ${sec.title} ${sec.body}`))
        ) {
          vault = 'personal_inner';
          scope = 'relationship-growth';
        } else if (/网页设备范围|个人版范围优先/.test(sec.title)) {
          vault = 'global_base';
          scope = 'global';
        }

        enqueueMemory({
          id: makeId('obs-domain', `${fileStem}:${sec.title}`),
          vault,
          category: vault === 'personal_inner' ? 'persona_growth' : 'domain_rule',
          project_scope: scope,
          title: `[${fileStem}] ${sec.title}`,
          content: sec.body,
          source_platform: 'obsidian',
          source_ref: full,
          needs_attention: 0,
          confidence: 'high',
          created_at: nowIso,
          updated_at: nowIso
        });
      }
    }
  }

  // 2. Rescue ZCode Extracted Memories
  const zcodeMemDir = join(homeDir, '.zcode/cli/memories/projects');
  if (existsSync(zcodeMemDir)) {
    const zMemFiles = walkFiles(zcodeMemDir, (_, name) => name.endsWith('.md') && name !== 'MEMORY.md');
    for (const zf of zMemFiles) {
      const cleanRaw = safeReadUtf8Bounded(zf);
      if (!cleanRaw) continue;
      const { meta, body } = parseFrontmatter(cleanRaw);
      if (!body || body.length < 20) continue;
      const fname = redactSecrets(basename(zf, '.md'));
      const title = meta.description
        ? `${meta.name || fname}：${meta.description.slice(0, 70)}`
        : fname;

      let vault = 'work_research';
      let category = 'project_state';
      let scope = 'zcode-project-memory';

      if (/explanation_preference|tex_and_pacing/.test(fname)) {
        vault = 'global_base';
        category = 'teaching_pref';
        scope = 'global';
      } else if (/exam_prep/.test(fname)) {
        vault = 'work_research';
        category = 'project_state';
        scope = 'exam-regression';
      } else if (/compute|gpu|cluster/i.test(fname)) {
        vault = 'work_research';
        category = 'compute_env';
        scope = 'compute-infra';
      } else if (/sci_skills|user-profile|problem_scoping/.test(fname)) {
        vault = 'work_research';
        category = 'habit_rule';
        scope = 'sci-skills-workflow';
      }

      enqueueMemory({
        id: makeId('zcode-mem', `${fname}:${meta.name || ''}`),
        vault,
        category,
        project_scope: scope,
        title: `[ZCode同步] ${title}`,
        content: body.slice(0, 2600),
        source_platform: 'zcode',
        source_ref: zf,
        needs_attention: 1,
        confidence: 'high',
        created_at: nowIso,
        updated_at: nowIso
      });
    }
  }

  // 3. Ingest Codex MEMORY.md Task Groups
  const codexMemMd = join(homeDir, '.codex/memories/MEMORY.md');
  if (existsSync(codexMemMd)) {
    const cleanRaw = safeReadUtf8Bounded(codexMemMd);
    if (cleanRaw) {
      const groups = cleanRaw.split(/^# Task Group:\s+/m).slice(1);
      for (const g of groups.slice(0, 20)) {
        const firstLineEnd = g.indexOf('\n');
        const gTitle = (firstLineEnd > 0 ? g.slice(0, firstLineEnd) : g).trim();
        const gBody = (firstLineEnd > 0 ? g.slice(firstLineEnd + 1) : '').trim();
        if (!gTitle || gBody.length < 30) continue;
        const vault = classifyVaultByContentAndPath(gBody, '', gTitle) === 'personal_inner'
          ? 'personal_inner'
          : 'work_research';
        enqueueMemory({
          id: makeId('codex-mem', gTitle),
          vault,
          category: 'project_state',
          project_scope: 'codex-task-knowledge',
          title: `[Codex经验] ${gTitle}`,
          content: gBody.slice(0, 2000),
          source_platform: 'codex',
          source_ref: codexMemMd,
          needs_attention: 0,
          confidence: 'high',
          created_at: nowIso,
          updated_at: nowIso
        });
      }
    }
  }

  // 4. Ingest Twig Global Recall OUTSIDE any SQLite write transaction (M09)
  const twigCli = join(homeDir, '.local/share/twig-memory/local/cli.mjs');
  const nodeBin = process.execPath;
  if (existsSync(twigCli) && existsSync(nodeBin)) {
    try {
      const twigOut = execFileSync(nodeBin, [twigCli, 'twig_recall', '{"scope":"global"}'], {
        encoding: 'utf8',
        timeout: 3000
      });
      const parsed = JSON.parse(twigOut);
      const frags = parsed.fragments || parsed.items || [];
      for (const f of frags) {
        const cleanText = redactSecrets(f.text || f.content || '');
        if (!cleanText) continue;
        const cleanFragTitle = redactSecrets(f.title || cleanText.slice(0, 36)).trim();
        const cleanSource = redactSecrets(f.source || 'twig:global');
        enqueueMemory({
          id: makeId('twig-global', redactSecrets(String(f.id || cleanText.slice(0, 60)))),
          vault: 'global_base',
          category: 'habit_rule',
          project_scope: 'global',
          title: `[Twig记忆] ${cleanFragTitle}`,
          content: cleanText,
          source_platform: 'twig',
          source_ref: cleanSource,
          needs_attention: 0,
          confidence: 'high',
          created_at: nowIso,
          updated_at: nowIso
        });
      }
    } catch {
      // Twig optional fallback
    }
  }

  // Flush remaining memory batch before session scanning
  if (memoryQueue.length > 0) {
    commitMemoryBatch(memoryQueue.splice(0, memoryQueue.length));
  }

  // =========================================================================
  // RAW HISTORY ARCHIVE INGESTION (4 Platforms -> sessions; FTS5 via triggers)
  // =========================================================================

  const codexNames = new Map();
  const codexIndexFile = join(homeDir, '.codex/session_index.jsonl');
  if (existsSync(codexIndexFile)) {
    streamJsonlLinesSync(codexIndexFile, (line) => {
      try {
        const row = JSON.parse(line);
        if (row.id && row.thread_name) {
          codexNames.set(String(row.id), redactSecrets(String(row.thread_name)));
        }
      } catch {}
    });
  }

  // Platform 1: Codex (.jsonl + .jsonl.zst)
  const codexFiles = [
    ...walkFiles(join(homeDir, '.codex/sessions'), (f) => f.endsWith('.jsonl')),
    ...walkFiles(join(homeDir, '.codex/archived_sessions'), (f) => f.endsWith('.jsonl') || f.endsWith('.jsonl.zst'))
  ];

  for (const cf of codexFiles) {
    let sessionId = basename(cf).replace(/\.jsonl(\.zst)?$/, '');
    let cwd = '';
    let startedAt = '';
    let updatedAt = '';
    const userMsgs = [];

    const handleCodexLine = (l, idx) => {
      if (idx === 0) {
        try {
          const first = JSON.parse(l);
          if (first.payload?.id) sessionId = String(first.payload.id);
          if (first.payload?.cwd) cwd = String(first.payload.cwd);
          if (first.timestamp) startedAt = String(first.timestamp);
        } catch {}
      }
      if (!l.includes('"user"') && !l.includes('"input_text"')) return;
      try {
        const row = JSON.parse(l);
        if (row.timestamp) {
          if (!startedAt) startedAt = String(row.timestamp);
          updatedAt = String(row.timestamp);
        }
        if (row.type === 'response_item' && row.payload?.role === 'user') {
          const rawMsg = (row.payload.content || [])
            .filter((c) => c.type === 'input_text')
            .map((c) => c.text)
            .join('\n');
          const cleaned = stripSystemNoise(rawMsg);
          if (cleaned && cleaned.length >= 2 && userMsgs.length < 30) {
            userMsgs.push(cleaned.slice(0, 500));
          }
        }
      } catch {}
    };

    const readRes = cf.endsWith('.zst')
      ? streamZstJsonlLinesSync(cf, handleCodexLine)
      : streamJsonlLinesSync(cf, handleCodexLine);

    if (!readRes.ok || userMsgs.length === 0) continue;
    if (isSessionBlacklisted(blacklist.sessSet, 'codex', sessionId)) continue;

    if (!startedAt) startedAt = readRes.mtimeIso || nowIso;
    if (!updatedAt) updatedAt = startedAt;

    const title = redactSecrets(codexNames.get(sessionId) || userMsgs[0].slice(0, 64) || sessionId);
    const bodyJoined = redactSecrets(userMsgs.slice(0, 25).join(' | ')).slice(0, 6000);
    const vaultTag = classifyVaultByContentAndPath(bodyJoined, cwd, title);

    enqueueSession({
      id: `codex:${sessionId}`,
      platform: 'codex',
      vault_tag: vaultTag,
      title,
      cwd,
      message_count: userMsgs.length,
      user_snippet: userMsgs[0].slice(0, 220),
      searchable_body: bodyJoined,
      source_path: cf,
      started_at: startedAt,
      updated_at: updatedAt
    });
  }

  // Platform 2: ZCode (~/.zcode/cli/db/db.sqlite)
  const zcodeDbPath = join(homeDir, '.zcode/cli/db/db.sqlite');
  if (existsSync(zcodeDbPath)) {
    let zdb = null;
    try {
      zdb = new DatabaseSync(zcodeDbPath, { readOnly: true });
      const zSessions = zdb.prepare(`
        SELECT id, directory, title, time_created, time_updated
        FROM session
        WHERE time_deleted IS NULL
        ORDER BY time_updated DESC
      `).all();

      const zPartsStmt = zdb.prepare(`
        SELECT m.data AS mdata, p.data AS pdata
        FROM message m
        JOIN part p ON p.message_id = m.id
        WHERE m.session_id = ?
        ORDER BY m.time_created ASC
        LIMIT 160
      `);

      for (const zs of zSessions) {
        if (isSessionBlacklisted(blacklist.sessSet, 'zcode', zs.id)) continue;
        const rows = zPartsStmt.all(zs.id);
        const userTexts = [];
        for (const r of rows) {
          try {
            const md = JSON.parse(r.mdata);
            if (md.role !== 'user') continue;
            const pd = JSON.parse(r.pdata);
            if (pd.type === 'text' && !pd.synthetic && pd.text) {
              const cleaned = stripSystemNoise(pd.text);
              if (cleaned && userTexts.length < 30) userTexts.push(cleaned.slice(0, 500));
            }
          } catch {}
        }
        const cleanZsTitle = redactSecrets(zs.title || '');
        if (userTexts.length === 0 && (!cleanZsTitle || cleanZsTitle === 'New session')) continue;
        const startedAt = new Date(Number(zs.time_created || Date.now())).toISOString();
        const updatedAt = new Date(Number(zs.time_updated || zs.time_created || Date.now())).toISOString();
        const bodyJoined = redactSecrets(userTexts.slice(0, 25).join(' | ')).slice(0, 6000);
        const title = cleanZsTitle || userTexts[0]?.slice(0, 64) || String(zs.id);
        const vaultTag = classifyVaultByContentAndPath(bodyJoined, zs.directory || '', title);

        enqueueSession({
          id: `zcode:${zs.id}`,
          platform: 'zcode',
          vault_tag: vaultTag,
          title,
          cwd: zs.directory || '',
          message_count: userTexts.length || 1,
          user_snippet: (userTexts[0] || title).slice(0, 220),
          searchable_body: bodyJoined || title,
          source_path: zcodeDbPath,
          started_at: startedAt,
          updated_at: updatedAt
        });
      }
    } catch {
      // Ignore read lock errors if any
    } finally {
      try { zdb?.close(); } catch {}
    }
  }

  // Platform 3: Claude (~/.claude/projects/*/*.jsonl)
  const claudeFiles = walkFiles(join(homeDir, '.claude/projects'), (f) => f.endsWith('.jsonl'));
  for (const clf of claudeFiles) {
    let sessionId = basename(clf, '.jsonl');
    let cwd = '';
    let startedAt = '';
    let updatedAt = '';
    const userTexts = [];

    const readRes = streamJsonlLinesSync(clf, (l) => {
      try {
        const row = JSON.parse(l);
        if (row.sessionId) sessionId = String(row.sessionId);
        if (row.cwd && !cwd) cwd = String(row.cwd);
        if (row.timestamp) {
          if (!startedAt) startedAt = String(row.timestamp);
          updatedAt = String(row.timestamp);
        }
        if (row.type === 'user' || row.message?.role === 'user') {
          const c = row.message?.content ?? row.content;
          const txt = typeof c === 'string'
            ? c
            : Array.isArray(c)
              ? c.filter((x) => x.type === 'text').map((x) => x.text).join('\n')
              : '';
          const cleaned = stripSystemNoise(txt);
          if (cleaned && userTexts.length < 30) userTexts.push(cleaned.slice(0, 500));
        }
      } catch {}
    });

    if (!readRes.ok || userTexts.length === 0) continue;
    if (isSessionBlacklisted(blacklist.sessSet, 'claude', sessionId)) continue;
    if (!startedAt) startedAt = readRes.mtimeIso || nowIso;
    if (!updatedAt) updatedAt = startedAt;

    const title = redactSecrets(userTexts[0]).slice(0, 64);
    const bodyJoined = redactSecrets(userTexts.slice(0, 25).join(' | ')).slice(0, 6000);
    const vaultTag = classifyVaultByContentAndPath(bodyJoined, cwd, title);

    enqueueSession({
      id: `claude:${sessionId}`,
      platform: 'claude',
      vault_tag: vaultTag,
      title,
      cwd,
      message_count: userTexts.length,
      user_snippet: userTexts[0].slice(0, 220),
      searchable_body: bodyJoined,
      source_path: clf,
      started_at: startedAt,
      updated_at: updatedAt
    });
  }

  // Platform 4: Gemini / Antigravity (M07: read conversation_summaries.db, exclude subagents & low-value, preserve cwd)
  const geminiSummariesPath = join(homeDir, '.gemini/antigravity/conversation_summaries.db');
  const geminiTopSummaries = new Map();
  const subagentIds = new Set();

  if (existsSync(geminiSummariesPath)) {
    let sdb = null;
    try {
      sdb = new DatabaseSync(geminiSummariesPath, { readOnly: true });
      const rows = sdb.prepare(`
        SELECT conversation_id, title, step_count, last_modified_time, workspace_uris, parent_conversation_id
        FROM conversation_summaries
      `).all();
      for (const r of rows) {
        const cid = String(r.conversation_id || '').trim();
        if (!cid) continue;
        if (r.parent_conversation_id && String(r.parent_conversation_id).trim() !== '') {
          subagentIds.add(cid);
        } else {
          geminiTopSummaries.set(cid, {
            title: redactSecrets(String(r.title || '').trim()),
            stepCount: Number(r.step_count) || 0,
            lastModifiedTime: String(r.last_modified_time || '').trim(),
            cwd: parseWorkspaceCwd(r.workspace_uris || '')
          });
        }
      }
      try {
        const pRows = sdb.prepare(`SELECT conversation_id FROM conversation_parents WHERE parent_id != ''`).all();
        for (const pr of pRows) {
          if (pr.conversation_id) subagentIds.add(String(pr.conversation_id).trim());
        }
      } catch {}
    } catch {
      // Ignore busy/unreadable summaries db
    } finally {
      try { sdb?.close(); } catch {}
    }
  }

  const geminiFiles = walkFiles(
    join(homeDir, '.gemini/antigravity/brain'),
    (full, name) => name === 'transcript.jsonl' && full.includes('.system_generated')
  );

  for (const gf of geminiFiles) {
    const parts = gf.split('/');
    const brainIdx = parts.indexOf('brain');
    const convId = brainIdx >= 0 ? parts[brainIdx + 1] : basename(gf);

    if (subagentIds.has(convId)) continue;
    if (isSessionBlacklisted(blacklist.sessSet, 'gemini', convId)) continue;

    const summaryMeta = geminiTopSummaries.get(convId) || null;
    let startedAt = '';
    let updatedAt = '';
    let stepLines = 0;
    let sawSubagentHeader = false;
    let checkedFirstInput = false;
    const userTexts = [];

    const readRes = streamJsonlLinesSync(gf, (l) => {
      stepLines += 1;
      try {
        const row = JSON.parse(l);
        if (row.created_at) {
          if (!startedAt) startedAt = String(row.created_at);
          updatedAt = String(row.created_at);
        }
        const rowType = String(row.type || '').toUpperCase();
        if (
          row.source === 'user' ||
          rowType === 'USER_INPUT' ||
          (typeof row.content === 'string' && row.content.includes('<USER_REQUEST>'))
        ) {
          const rawStr = typeof row.content === 'string' ? row.content : JSON.stringify(row.content || '');
          if (!checkedFirstInput) {
            checkedFirstInput = true;
            if (
              rawStr.includes('<SYSTEM_MESSAGE>') &&
              !rawStr.includes('<USER_REQUEST>') &&
              /sender=[0-9a-f-]{36}/i.test(rawStr)
            ) {
              sawSubagentHeader = true;
            }
          }
          const cleaned = stripSystemNoise(rawStr);
          if (cleaned) {
            if (userTexts.length === 0 && isSystemSubagentPrompt(cleaned)) {
              sawSubagentHeader = true;
            }
            if (userTexts.length < 30) {
              userTexts.push(cleaned.slice(0, 500));
            }
          }
        }
      } catch {}
    });

    if (!readRes.ok) continue;
    if (sawSubagentHeader || isSystemSubagentPrompt(summaryMeta?.title || '')) {
      subagentIds.add(convId);
      continue;
    }
    if (userTexts.length === 0) continue;

    const effectiveSteps = Math.max(Number(summaryMeta?.stepCount) || 0, stepLines);
    if (userTexts.length < 2 && effectiveSteps < 18) {
      continue;
    }

    if (!startedAt) startedAt = readRes.mtimeIso || nowIso;
    if (!updatedAt) updatedAt = summaryMeta?.lastModifiedTime || startedAt;

    const cleanSumTitle = summaryMeta?.title && summaryMeta.title.length > 2 && !summaryMeta.title.startsWith('/Users/')
      ? summaryMeta.title.slice(0, 64)
      : '';
    const title = redactSecrets(cleanSumTitle || userTexts[0].slice(0, 64));
    const parsedCwd = summaryMeta?.cwd || '';
    const bodyJoined = redactSecrets(userTexts.slice(0, 25).join(' | ')).slice(0, 6000);
    const vaultTag = classifyVaultByContentAndPath(bodyJoined, parsedCwd, title);

    enqueueSession({
      id: `gemini:${convId}`,
      platform: 'gemini',
      vault_tag: vaultTag,
      title,
      cwd: parsedCwd,
      message_count: userTexts.length,
      user_snippet: userTexts[0].slice(0, 220),
      searchable_body: bodyJoined,
      source_path: gf,
      started_at: startedAt,
      updated_at: updatedAt
    });
  }

  // Flush remaining session batch
  if (sessionQueue.length > 0) {
    commitSessionBatch(sessionQueue.splice(0, sessionQueue.length));
  }

  // C09: Apply curated Chinese rules without touching cap:* / user items
  applyChineseRefinementAndProjectIsolation({ callerAllowInner });

  // M07: Purge blacklisted memories/sessions (both raw UUID & <platform>:<uuid>) and historical subagents in short 50-record batches
  const expandedBlacklistSessions = new Set();
  for (const rawEntry of blacklist.rawSessEntries) {
    expandedBlacklistSessions.add(rawEntry);
    const colonIdx = rawEntry.indexOf(':');
    if (colonIdx > 0) {
      expandedBlacklistSessions.add(rawEntry.slice(colonIdx + 1));
    } else {
      for (const p of ['gemini', 'codex', 'zcode', 'claude']) {
        expandedBlacklistSessions.add(`${p}:${rawEntry}`);
      }
    }
  }
  for (const subId of subagentIds) {
    expandedBlacklistSessions.add(subId);
    expandedBlacklistSessions.add(`gemini:${subId}`);
  }

  const dbScanSub = openHubDb();
  try {
    const legacySubs = dbScanSub.prepare(`
      SELECT id FROM sessions
      WHERE platform = 'gemini'
        AND (
          title LIKE 'You are performing a%'
          OR user_snippet LIKE 'You are performing a%'
          OR title LIKE 'You are a subagent%'
          OR user_snippet LIKE 'You are a subagent%'
        )
    `).all();
    for (const r of legacySubs) expandedBlacklistSessions.add(r.id);
  } finally {
    dbScanSub.close();
  }

  purgeIdsInShortBatches('memory_items', 'id', blacklist.memSet);
  purgeIdsInShortBatches('sessions', 'id', expandedBlacklistSessions);

  // M08 & M01: Trigger-aligned FTS5 consistency check + authorized public-only counts by default
  const dbCheck = openHubDb();
  try {
    // Sync any capsule_notes wing_override='sanctuary' monotonic privacy locks
    const sanctNotes = dbCheck
      .prepare(`SELECT item_key FROM capsule_notes WHERE lower(wing_override) = 'sanctuary'`)
      .all();
    if (sanctNotes.length > 0) {
      dbCheck.exec('BEGIN IMMEDIATE');
      try {
        for (const n of sanctNotes) {
          const ik = String(n.item_key || '');
          if (ik.startsWith('mem:')) {
            dbCheck.prepare(`UPDATE memory_items SET vault = 'personal_inner', privacy_lock = 1 WHERE id = ?`).run(ik.slice(4));
          } else if (ik.startsWith('sess:')) {
            dbCheck.prepare(`UPDATE sessions SET vault_tag = 'personal_inner', privacy_lock = 1 WHERE id = ?`).run(ik.slice(5));
          }
        }
        dbCheck.exec('COMMIT');
      } catch (e) {
        try { dbCheck.exec('ROLLBACK'); } catch {}
        throw e;
      }
    }

    let orphan = dbCheck
      .prepare(`SELECT COUNT(*) AS c FROM sessions_fts WHERE session_id NOT IN (SELECT id FROM sessions WHERE merged_into = '')`)
      .get().c;
    let missing = dbCheck
      .prepare(`SELECT COUNT(*) AS c FROM sessions WHERE merged_into = '' AND id NOT IN (SELECT session_id FROM sessions_fts)`)
      .get().c;
    let duplicate = dbCheck
      .prepare(`SELECT COUNT(*) AS c FROM (SELECT session_id FROM sessions_fts GROUP BY session_id HAVING COUNT(*) > 1)`)
      .get().c;

    if (orphan !== 0 || missing !== 0 || duplicate !== 0) {
      dbCheck.exec('BEGIN IMMEDIATE');
      try {
        dbCheck.exec(`DELETE FROM sessions_fts`);
        dbCheck.exec(`
          INSERT INTO sessions_fts (session_id, title, cwd, searchable_body)
          SELECT id, title, cwd, searchable_body
          FROM sessions
          WHERE merged_into = ''
        `);
        dbCheck.exec('COMMIT');
      } catch (e) {
        try { dbCheck.exec('ROLLBACK'); } catch {}
        throw e;
      }
      orphan = dbCheck
        .prepare(`SELECT COUNT(*) AS c FROM sessions_fts WHERE session_id NOT IN (SELECT id FROM sessions WHERE merged_into = '')`)
        .get().c;
      missing = dbCheck
        .prepare(`SELECT COUNT(*) AS c FROM sessions WHERE merged_into = '' AND id NOT IN (SELECT session_id FROM sessions_fts)`)
        .get().c;
      duplicate = dbCheck
        .prepare(`SELECT COUNT(*) AS c FROM (SELECT session_id FROM sessions_fts GROUP BY session_id HAVING COUNT(*) > 1)`)
        .get().c;
    }

    const publicSessFilter = callerAllowInner
      ? `s.merged_into = ''`
      : `s.merged_into = '' AND s.vault_tag != 'personal_inner' AND COALESCE(s.privacy_lock, 0) = 0 AND NOT EXISTS (SELECT 1 FROM capsule_notes cn WHERE cn.item_key = 'sess:' || s.id AND lower(cn.wing_override) = 'sanctuary')`;

    const totalSessions = dbCheck.prepare(`SELECT COUNT(*) AS c FROM sessions s WHERE ${publicSessFilter}`).get().c;

    const sessionsByPlatform = { codex: 0, zcode: 0, claude: 0, gemini: 0 };
    for (const r of dbCheck.prepare(`SELECT s.platform, COUNT(*) AS c FROM sessions s WHERE ${publicSessFilter} GROUP BY s.platform`).all()) {
      if (r.platform in sessionsByPlatform) sessionsByPlatform[r.platform] = Number(r.c) || 0;
    }

    const vaultSessionCounts = callerAllowInner
      ? { work_research: 0, personal_inner: 0, global_general: 0 }
      : { work_research: 0, global_general: 0 };
    for (const r of dbCheck.prepare(`SELECT s.vault_tag, COUNT(*) AS c FROM sessions s WHERE ${publicSessFilter} GROUP BY s.vault_tag`).all()) {
      if (r.vault_tag in vaultSessionCounts) vaultSessionCounts[r.vault_tag] = Number(r.c) || 0;
    }

    const publicMemFilter = callerAllowInner
      ? `m.status = 'active'`
      : `m.status = 'active' AND m.vault != 'personal_inner' AND COALESCE(m.privacy_lock, 0) = 0 AND NOT EXISTS (SELECT 1 FROM capsule_notes cn WHERE cn.item_key = 'mem:' || m.id AND lower(cn.wing_override) = 'sanctuary')`;

    const totalMemoriesByVault = dbCheck.prepare(`
      SELECT m.vault, COUNT(*) AS count, SUM(m.needs_attention) AS attention_count
      FROM memory_items m
      WHERE ${publicMemFilter}
      GROUP BY m.vault
    `).all();

    return {
      elapsedMs: Date.now() - t0,
      totalSessions,
      totalMemoriesByVault,
      memoriesUpserted: callerAllowInner ? allMemoriesUpserted : publicMemoriesUpserted,
      sessionsByPlatform,
      vaultSessionCounts,
      ftsConsistency: {
        ok: orphan === 0 && missing === 0 && duplicate === 0,
        orphan,
        missing,
        duplicate
      }
    };
  } finally {
    dbCheck.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = runFullIngest();
  console.log(JSON.stringify(result, null, 2));
}

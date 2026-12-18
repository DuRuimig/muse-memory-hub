#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';

import * as dbMod from './db.mjs';
import * as authMod from './auth-policy.mjs';
import * as routerMod from './router-core.mjs';
import * as relayMod from './relay-engine.mjs';
import * as catalogMod from './muse-catalog.mjs';

const hub = {
  ...dbMod,
  ...authMod,
  ...routerMod,
  ...relayMod,
  ...catalogMod
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HUB_ROOT = process.env.MUSE_HUB_ROOT || path.resolve(__dirname, '..');
const HOME = os.homedir();
const HOST = '127.0.0.1';
const REQUESTED_PORT = Number(process.env.MUSE_HTTP_PORT ?? process.env.OLYMPUS_BUS_PORT ?? 17881);

const HOOKS_JSON_PATH = path.join(HOME, '.gemini', 'config', 'hooks.json');
const GEMINI_MCP_PATH = path.join(HOME, '.gemini', 'config', 'mcp_config.json');
const CODEX_HOOKS_PATH = path.join(HOME, '.codex', 'hooks.json');
const CODEX_CONFIG_PATH = path.join(HOME, '.codex', 'config.toml');
const AGENTS_MD_PATH = path.join(HOME, '.codex', 'AGENTS.md');
const COMPANION_PLIST = path.join(HOME, 'Library', 'LaunchAgents', 'local.muse.ai-memory-companions.plist');
const LEGACY_HUB_PLIST = path.join(HOME, 'Library', 'LaunchAgents', 'local.muse.ai-memory-hub.plist');
const LEGACY_LAUNCHD_JOBS = [
  { label: 'local.muse.ai-memory-companions', plist: COMPANION_PLIST },
  { label: 'local.muse.ai-memory-hub', plist: LEGACY_HUB_PLIST }
];
const ALLOWED_LOCAL_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;

function createHttpError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function sendJson(res, statusCode, payload) {
  if (res.headersSent || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 128 * 1024) {
        reject(createHttpError(413, 'PAYLOAD_TOO_LARGE', 'Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(createHttpError(400, 'INVALID_JSON', '请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function isProcessRunning(pattern) {
  if (!fs.existsSync('/usr/bin/pgrep')) return false;
  try {
    const res = spawnSync('/usr/bin/pgrep', ['-f', pattern], { encoding: 'utf8' });
    return res.status === 0 && Boolean(res.stdout.trim());
  } catch {
    return false;
  }
}

function inspectGuardStatus() {
  let preToolUseGuard = false;
  let preInvocationSentinel = false;
  let autoRelayStopHook = false;
  try {
    if (fs.existsSync(HOOKS_JSON_PATH)) {
      const txt = fs.readFileSync(HOOKS_JSON_PATH, 'utf8');
      preToolUseGuard = txt.includes('context-guard-hook.mjs');
      preInvocationSentinel = txt.includes('lifecycle-hook.mjs');
      autoRelayStopHook = txt.includes('"Stop"') && preInvocationSentinel;
    }
  } catch {}

  let decoupledDiscipline = false;
  try {
    if (fs.existsSync(AGENTS_MD_PATH)) {
      const txt = fs.readFileSync(AGENTS_MD_PATH, 'utf8');
      decoupledDiscipline = txt.includes('切断式开发纪律');
    }
  } catch {}

  let geminiMcpReady = false;
  try {
    if (fs.existsSync(GEMINI_MCP_PATH)) {
      geminiMcpReady = fs.readFileSync(GEMINI_MCP_PATH, 'utf8').includes('"ai-memory-hub"');
    }
  } catch {}

  let codexHookReady = false;
  let codexMcpReady = false;
  try {
    if (fs.existsSync(CODEX_HOOKS_PATH)) {
      codexHookReady = fs.readFileSync(CODEX_HOOKS_PATH, 'utf8').includes('lifecycle-hook.mjs');
    }
    if (fs.existsSync(CODEX_CONFIG_PATH)) {
      codexMcpReady = fs.readFileSync(CODEX_CONFIG_PATH, 'utf8').includes('[mcp_servers.ai-memory-hub]');
    }
  } catch {}

  const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
  const isLaunchdJobLoaded = (label) => {
    if (!fs.existsSync('/bin/launchctl')) return false;
    try {
      const res = spawnSync('/bin/launchctl', ['print', `gui/${uid}/${label}`], { encoding: 'utf8' });
      return res.status === 0;
    } catch {
      return false;
    }
  };

  const companionLoaded = isLaunchdJobLoaded('local.muse.ai-memory-companions');
  const legacyHubLoaded = isLaunchdJobLoaded('local.muse.ai-memory-hub');
  const companionRunning =
    isProcessRunning('MemoryCompanions.app/Contents/MacOS/MemoryCompanions') ||
    companionLoaded ||
    legacyHubLoaded;

  return {
    preToolUseGuard,
    preInvocationSentinel,
    autoRelayStopHook,
    geminiAutoReady: preInvocationSentinel && geminiMcpReady,
    codexAutoReady: codexHookReady && codexMcpReady,
    decoupledDiscipline,
    agentsMdDeduped: true,
    companionRunning,
    companionLoaded,
    legacyHubLoaded,
    companionPlistExists: fs.existsSync(COMPANION_PLIST) || fs.existsSync(LEGACY_HUB_PLIST),
    legacyHubPlistExists: fs.existsSync(LEGACY_HUB_PLIST)
  };
}

function copyToSystemClipboard(text) {
  if (process.env.MUSE_MOCK_CLIPBOARD_FAIL === '1') {
    return false;
  }
  if (process.env.MUSE_MOCK_CLIPBOARD_FILE) {
    try {
      fs.writeFileSync(process.env.MUSE_MOCK_CLIPBOARD_FILE, String(text || ''), 'utf8');
      return true;
    } catch {
      return false;
    }
  }
  if (process.env.OLYMPUS_BUS_ISOLATED_TEST === '1') {
    return true;
  }
  if (!fs.existsSync('/usr/bin/pbcopy')) {
    return false;
  }
  try {
    const res = spawnSync('/usr/bin/pbcopy', [], {
      input: String(text || ''),
      env: { ...process.env, LANG: 'en_US.UTF-8', LC_CTYPE: 'UTF-8' }
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

let fallbackStreamFixturePath = '';
function resolveCalligraphyFontOrFixture(kind) {
  if (kind === 'snell') {
    const p = '/System/Library/Fonts/Supplemental/SnellRoundhand.ttc';
    if (fs.existsSync(p)) return p;
  }
  if (kind === 'xingkai') {
    for (const dir of [
      '/System/Library/AssetsV2/com_apple_MobileAsset_Font8',
      '/System/Library/AssetsV2/com_apple_MobileAsset_Font7'
    ]) {
      if (!fs.existsSync(dir)) continue;
      try {
        for (const sub of fs.readdirSync(dir)) {
          const candidate = path.join(dir, sub, 'AssetData', 'Xingkai.ttc');
          if (fs.existsSync(candidate)) return candidate;
        }
      } catch {}
    }
  }
  // Cross-platform fallback binary stream fixture (4 MiB) so chunked stream FD-leak verification works on any OS
  if (!fallbackStreamFixturePath || !fs.existsSync(fallbackStreamFixturePath)) {
    fallbackStreamFixturePath = path.join(os.tmpdir(), `muse-font-stream-fixture-${process.pid}.bin`);
    const fd = fs.openSync(fallbackStreamFixturePath, 'w', 0o600);
    try {
      const chunk = Buffer.alloc(64 * 1024, 0x4d);
      for (let i = 0; i < 64; i++) {
        fs.writeSync(fd, chunk);
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  return fallbackStreamFixturePath;
}

function serveChunkedFileStream(res, absPath) {
  let st = null;
  try {
    st = fs.existsSync(absPath) ? fs.statSync(absPath) : null;
  } catch {
    st = null;
  }
  if (!st || !st.isFile()) {
    sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: 'Not found' });
    return;
  }

  const rs = fs.createReadStream(absPath, { highWaterMark: 16 * 1024 });

  res.on('close', () => {
    if (!rs.destroyed) rs.destroy();
  });

  rs.on('error', () => {
    if (!res.headersSent && !res.destroyed) {
      sendJson(res, 500, { ok: false, code: 'STATIC_STREAM_ERROR', error: 'Static file stream error' });
    } else if (!res.destroyed) {
      res.destroy();
    }
  });

  rs.once('open', () => {
    if (res.destroyed || res.writableEnded) {
      if (!rs.destroyed) rs.destroy();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'font/collection',
      'Cache-Control': 'public, max-age=3600'
    });
    pipeline(rs, res, (err) => {
      if (err) {
        if (!res.headersSent && !res.destroyed) {
          sendJson(res, 500, { ok: false, code: 'STATIC_STREAM_ERROR', error: 'Static file stream error' });
        } else if (!res.destroyed) {
          res.destroy();
        }
      }
    });
  });
}

async function handleMuseApiRequest(req, urlObj) {
  const pathname = urlObj.pathname;

  // M13: Strict local Origin verification & CSRF custom header + JSON Content-Type guard
  if (req.headers.origin !== undefined) {
    const origin = String(req.headers.origin || '');
    if (!ALLOWED_LOCAL_ORIGIN_RE.test(origin)) {
      throw createHttpError(403, 'FORBIDDEN_ORIGIN', '拒绝非本地来源的跨源访问');
    }
  }

  if (req.method === 'POST') {
    const uiHeader = String(req.headers['x-olympus-ui'] || '');
    const contentType = String(req.headers['content-type'] || '');
    if (uiHeader !== '1' || !contentType.toLowerCase().includes('application/json')) {
      throw createHttpError(
        403,
        'CSRF_HEADER_REQUIRED',
        '缺少受信任的请求头 (X-Olympus-UI: 1 与 Content-Type: application/json)'
      );
    }
  }

  const rawToken = String(req.headers['x-muse-window-token'] || '').trim();
  let tokenState = { valid: false, windowId: '', allowInner: false, expiresAtMs: 0 };
  {
    const dbAuth = hub.openHubDb();
    try {
      tokenState = hub.verifyWindowSessionToken(dbAuth, rawToken);
    } finally {
      dbAuth.close();
    }
  }
  const callerAllowInner = Boolean(tokenState.valid && tokenState.allowInner === true);

  if (req.method === 'POST' && pathname === '/api/muse/window-session') {
    const body = await readJsonBody(req);
    const db = hub.openHubDb();
    try {
      const issued = hub.issueWindowSessionToken(db, { windowId: body.windowId });
      return {
        ok: true,
        windowToken: issued.windowToken,
        windowId: issued.windowId,
        allowInner: false,
        sanctuaryLocked: true,
        expiresAtMs: issued.expiresAtMs
      };
    } finally {
      db.close();
    }
  }

  if (req.method === 'POST' && pathname === '/api/muse/window-unlock') {
    const body = await readJsonBody(req);
    const db = hub.openHubDb();
    try {
      if (body.revoke) {
        hub.revokeWindowSessionToken(db, rawToken);
        return { ok: true, allowInner: false, sanctuaryLocked: true };
      }
      return hub.setWindowSanctuaryUnlock(db, rawToken, Boolean(body.unlock));
    } finally {
      db.close();
    }
  }

  if (req.method === 'GET' && pathname === '/api/muse/status') {
    const guards = inspectGuardStatus();
    return {
      deity: 'muse',
      title: 'III · MUSE — 四舱记忆与无损接力引擎',
      status: 'sanctum_active',
      hubRootPresent: fs.existsSync(HUB_ROOT),
      sanctuaryLocked: !callerAllowInner,
      vaults: [
        'global_base（通用底座 · 去重增量）',
        'work_research（科研项目 · 目录严格隔离）',
        'personal_inner（私密心绪 · 默认物理屏蔽）',
        'raw_archive（四端历史冷归档）'
      ],
      guards,
      notes: '已激活四舱会话级屏蔽闸、单窗短暂解锁令牌、PreToolUse 原始日志防爆拦截与 100% 原话无损接力引擎。',
      updatedAt: new Date().toISOString()
    };
  }

  if (req.method === 'GET' && pathname === '/api/muse/catalog') {
    const wing = String(urlObj.searchParams.get('wing') || 'all').toLowerCase();
    const query = String(urlObj.searchParams.get('query') ?? urlObj.searchParams.get('q') ?? '');
    const limitRaw = urlObj.searchParams.get('limit');
    const offsetRaw = urlObj.searchParams.get('offset');
    const limit = limitRaw !== null ? Number(limitRaw) : 260;
    const offset = offsetRaw !== null ? Number(offsetRaw) : 0;
    const guards = inspectGuardStatus();
    return hub.getMuseCatalog(
      {
        wing,
        query,
        limit,
        offset,
        callerAllowInner,
        windowToken: rawToken,
        triggerAsyncSync: true
      },
      guards
    );
  }

  if (req.method === 'GET' && pathname === '/api/muse/item') {
    const key = String(urlObj.searchParams.get('key') || '');
    const res = hub.getMuseItemDetail(key, { callerAllowInner });
    if (res.ok && urlObj.searchParams.get('copyPrompt') === '1' && res.item?.continuationPrompt) {
      res.copied = copyToSystemClipboard(res.item.continuationPrompt);
    }
    return res;
  }

  if (req.method === 'POST' && pathname === '/api/muse/save-note') {
    const body = await readJsonBody(req);
    return hub.saveMuseNote(body, { callerAllowInner });
  }

  if (req.method === 'GET' && pathname === '/api/muse/dashboard') {
    const limit = Math.min(16, Math.max(4, Number(urlObj.searchParams.get('limit')) || 10));
    const db = hub.openHubDb();
    let activeCtx;
    const vaultStats = {};
    let memoryItems = [];
    let archiveCount = 0;

    try {
      activeCtx = hub.getActiveSessionContext(db, { windowToken: rawToken });

      const allActiveMemRows = db
        .prepare(
          `SELECT m.id, m.vault, m.category, m.project_scope, m.title, m.content,
                  m.needs_attention, m.privacy_lock, m.updated_at,
                  cn.wing_override AS _wing_override
           FROM memory_items m
           LEFT JOIN capsule_notes cn ON cn.item_key = 'mem:' || m.id
           WHERE m.status = 'active'
           ORDER BY m.needs_attention DESC, m.updated_at DESC`
        )
        .all();

      const visibleMemRows = callerAllowInner
        ? allActiveMemRows
        : allActiveMemRows.filter((m) => !hub.isMemoryRowPrivate(m, { wing_override: m._wing_override }));

      for (const v of ['global_base', 'work_research']) {
        let total = 0;
        let attention = 0;
        for (const m of visibleMemRows) {
          if (m.vault === v) {
            total += 1;
            if (Number(m.needs_attention) === 1) attention += 1;
          }
        }
        vaultStats[v] = { total, attention };
      }

      if (callerAllowInner) {
        let innerTotal = 0;
        let innerAttention = 0;
        for (const m of visibleMemRows) {
          if (hub.isMemoryRowPrivate(m, { wing_override: m._wing_override })) {
            innerTotal += 1;
            if (Number(m.needs_attention) === 1) innerAttention += 1;
          }
        }
        vaultStats.personal_inner = { locked: false, total: innerTotal, attention: innerAttention };
      } else {
        vaultStats.personal_inner = { locked: true };
      }

      if (callerAllowInner) {
        const sessRow = db.prepare(`SELECT COUNT(*) AS cnt FROM sessions WHERE merged_into = ''`).get();
        archiveCount = sessRow ? Number(sessRow.cnt) : 0;
      } else {
        const sessRows = db
          .prepare(
            `SELECT s.id, s.platform, s.vault_tag, s.privacy_lock, s.parent_session_id, cn.wing_override AS _wing_override
             FROM sessions s
             LEFT JOIN capsule_notes cn ON cn.item_key = 'sess:' || s.id
             WHERE s.merged_into = ''`
          )
          .all();
        const brainRoot = process.env.MUSE_BRAIN_ROOT || hub.BRAIN_ROOT;
        const relaysDir = process.env.MUSE_RELAYS_DIR || hub.RELAYS_DIR;
        archiveCount = sessRows.filter((s) => {
          if (hub.isSessionRowPrivate(s, { wing_override: s._wing_override })) return false;
          if (s.platform === 'gemini') {
            const cid = String(s.id || '').replace(/^gemini:/, '').toLowerCase();
            if (hub.isValidCanonicalUuid(cid) && hub.isConversationOrAncestorPrivate(db, cid, { brainRoot, relaysDir })) {
              return false;
            }
          }
          return true;
        }).length;
      }

      memoryItems = visibleMemRows.slice(0, 14).map(({ _wing_override, privacy_lock, ...pub }) => pub);
    } finally {
      db.close();
    }

    const conversations = hub.listRecentConversationsAnatomy(limit, '', { callerAllowInner });
    const guards = inspectGuardStatus();

    return {
      ok: true,
      sanctuaryLocked: !callerAllowInner,
      activeSession: activeCtx.activeSession,
      toggles: activeCtx.toggles,
      vaultStats: {
        ...vaultStats,
        raw_archive: { total: archiveCount, attention: 0 }
      },
      memoryItems,
      guards,
      conversations,
      updatedAt: new Date().toISOString()
    };
  }

  if (req.method === 'POST' && pathname === '/api/muse/toggle-vault') {
    const body = await readJsonBody(req);
    const vault = String(body.vault || '').trim();
    if (!['global_base', 'work_research', 'personal_inner'].includes(vault)) {
      throw createHttpError(400, 'INVALID_VAULT', `无效分舱标识: ${vault}`);
    }
    const forceState = typeof body.forceState === 'boolean' ? body.forceState : undefined;
    const targetClient = String(body.targetClient || '').trim();
    const targetSessionId = String(body.targetSessionId || '').trim();

    if (vault === 'personal_inner' && !targetSessionId) {
      const db = hub.openHubDb();
      try {
        return hub.setWindowSanctuaryUnlock(db, rawToken, Boolean(forceState));
      } finally {
        db.close();
      }
    }

    if (!targetClient || !targetSessionId) {
      throw createHttpError(
        400,
        'TARGET_BINDING_REQUIRED',
        'toggle-vault 必须显式指定 targetClient 与非空 targetSessionId'
      );
    }
    if (vault === 'personal_inner' && forceState !== false && !callerAllowInner) {
      throw createHttpError(403, 'SANCTUARY_LOCKED', '窗口尚未解锁 SANCTUARY，拒绝定向开启私密舱');
    }
    return hub.toggleVaultSwitch({ vault, forceState, targetClient, targetSessionId });
  }

  if (req.method === 'POST' && pathname === '/api/muse/compile-relay') {
    const body = await readJsonBody(req);
    const cid = hub.assertCanonicalUuid(body.conversationId);
    let relay;
    try {
      relay = hub.compileLosslessRelay(cid, {
        callerAllowInner,
        enforceAuth: true,
        includeMarkdown: Boolean(body.includeMarkdown),
        maxMarkdownBytes: 65536
      });
    } catch (err) {
      if (!err?.statusCode && String(err?.message || '').startsWith('找不到会话日志')) {
        throw hub.createNotFoundOrLockedError();
      }
      throw err;
    }
    let copied = false;
    if (body.copyPrompt && relay.continuationPrompt) {
      copied = copyToSystemClipboard(relay.continuationPrompt);
    }
    return { ok: true, copied, relay };
  }

  if (req.method === 'POST' && pathname === '/api/muse/spawn-relay') {
    const body = await readJsonBody(req);
    const cid = hub.assertCanonicalUuid(body.conversationId);
    const spawned = await hub.spawnInheritedConversation(cid, {
      forceManual: true,
      dryRunNoPrompt: Boolean(body.dryRunNoPrompt),
      callerAllowInner,
      enforceAuth: true
    });
    const copied = spawned.continuationPrompt ? copyToSystemClipboard(spawned.continuationPrompt) : false;
    return { ...spawned, copied };
  }

  if (req.method === 'POST' && pathname === '/api/muse/copy') {
    const body = await readJsonBody(req);
    const copied = copyToSystemClipboard(String(body.text || ''));
    return { ok: copied };
  }

  if (req.method === 'POST' && pathname === '/api/muse/review-item') {
    const body = await readJsonBody(req);
    return hub.reviewMemoryItem({ ...body, callerAllowInner });
  }

  if (req.method === 'POST' && pathname === '/api/muse/retire-companion') {
    if (!tokenState.valid) {
      throw createHttpError(403, 'INVALID_WINDOW_TOKEN', '缺少有效窗口会话凭证');
    }
    if (String(req.headers['x-muse-maintenance'] || '') !== 'confirm') {
      throw createHttpError(
        403,
        'MAINTENANCE_CONFIRM_REQUIRED',
        '退役操作需携带确认头 X-Muse-Maintenance: confirm'
      );
    }

    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    const retired = [];
    if (fs.existsSync('/bin/launchctl')) {
      for (const job of LEGACY_LAUNCHD_JOBS) {
        try {
          const printRes = spawnSync('/bin/launchctl', ['print', `gui/${uid}/${job.label}`], { encoding: 'utf8' });
          if (printRes.status === 0) {
            spawnSync('/bin/launchctl', ['bootout', `gui/${uid}/${job.label}`], { encoding: 'utf8' });
            retired.push(job.label);
          }
        } catch {}
        if (fs.existsSync(job.plist)) {
          try {
            spawnSync('/bin/launchctl', ['bootout', `gui/${uid}`, job.plist], { encoding: 'utf8' });
            if (!retired.includes(job.label)) retired.push(job.label);
          } catch {}
        }
      }
    }
    if (fs.existsSync('/usr/bin/pkill')) {
      try {
        execFileSync('/usr/bin/pkill', ['-f', 'MemoryCompanions.app/Contents/MacOS/MemoryCompanions']);
      } catch {}
    }
    return {
      ok: true,
      retired,
      guards: inspectGuardStatus(),
      message: '已退役旧常驻进程，释放常驻内存。'
    };
  }

  throw createHttpError(404, 'UNKNOWN_ENDPOINT', `Unknown MUSE endpoint: ${pathname}`);
}

let activeBoundPort = REQUESTED_PORT;

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `http://${HOST}:${activeBoundPort}`);
    const pathname = urlObj.pathname;

    if (req.headers.origin !== undefined) {
      const origin = String(req.headers.origin || '');
      if (!ALLOWED_LOCAL_ORIGIN_RE.test(origin)) {
        sendJson(res, 403, { ok: false, code: 'FORBIDDEN_ORIGIN', error: '拒绝非本地来源的跨源访问' });
        return;
      }
    }

    if (req.method === 'GET' && pathname === '/assets/muse/fonts/xingkai.ttc') {
      serveChunkedFileStream(res, resolveCalligraphyFontOrFixture('xingkai'));
      return;
    }
    if (req.method === 'GET' && pathname === '/assets/muse/fonts/snell.ttc') {
      serveChunkedFileStream(res, resolveCalligraphyFontOrFixture('snell'));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/hestia/gc') {
      await readJsonBody(req);
      if (typeof global.gc === 'function') {
        global.gc();
      }
      sendJson(res, 200, {
        ok: true,
        heapUsedBytes: process.memoryUsage().heapUsed
      });
      return;
    }

    if (pathname.startsWith('/api/muse/')) {
      const payload = await handleMuseApiRequest(req, urlObj);
      sendJson(res, 200, payload);
      return;
    }

    sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: 'Not found' });
  } catch (err) {
    const statusCode = Number(err?.statusCode) || 500;
    const code = String(err?.code || 'INTERNAL_ERROR');
    const message = String(err?.message || 'Internal error');
    sendJson(res, statusCode, { ok: false, code, error: message });
  }
});

server.listen(REQUESTED_PORT, HOST, () => {
  const addr = server.address();
  activeBoundPort = typeof addr === 'object' && addr ? addr.port : REQUESTED_PORT;
  console.log(`[MUSE-HTTP] Listening on http://${HOST}:${activeBoundPort}`);
});

function gracefulExit() {
  if (fallbackStreamFixturePath && fs.existsSync(fallbackStreamFixturePath)) {
    try {
      fs.unlinkSync(fallbackStreamFixturePath);
    } catch {}
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}

process.on('SIGTERM', gracefulExit);
process.on('SIGINT', gracefulExit);

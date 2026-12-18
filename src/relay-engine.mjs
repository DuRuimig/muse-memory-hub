import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, relative } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { DatabaseSync } from 'node:sqlite';
import {
  classifyVaultByContentAndPath,
  DATA_DIR,
  openHubDb,
  redactSecrets,
  redactSecretsWithCount
} from './db.mjs';
import {
  assertCanonicalUuid,
  createNotFoundOrLockedError,
  isConversationOrAncestorPrivate,
  isValidCanonicalUuid,
  resolveContainedPath
} from './auth-policy.mjs';

const HOME = homedir();
export const BRAIN_ROOT = process.env.MUSE_BRAIN_ROOT || join(HOME, '.gemini', 'antigravity', 'brain');
export const SUMMARIES_DB_PATH =
  process.env.MUSE_SUMMARIES_DB_PATH || join(HOME, '.gemini', 'antigravity', 'conversation_summaries.db');
export const RELAYS_DIR = process.env.MUSE_RELAYS_DIR || join(DATA_DIR, 'relays');
export const ARTIFACTS_ARCHIVE_DIR = process.env.MUSE_ARTIFACTS_DIR || join(DATA_DIR, 'relay-artifacts');
export const CONTEXT_BUDGET_TOKENS = 512000;
export const EMERGENCY_HANDOFF_CEILING_RATIO = 0.99;

function getBrainRoot() {
  return process.env.MUSE_BRAIN_ROOT || BRAIN_ROOT;
}
function getSummariesDbPath() {
  return process.env.MUSE_SUMMARIES_DB_PATH || SUMMARIES_DB_PATH;
}
function getRelaysDir() {
  return process.env.MUSE_RELAYS_DIR || RELAYS_DIR;
}
function getArtifactsArchiveDir() {
  return process.env.MUSE_ARTIFACTS_DIR || ARTIFACTS_ARCHIVE_DIR;
}

const IMAGE_MEDIA_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.pdf', '.mp4', '.mov', '.wav', '.mp3']);
const ANATOMY_SUMMARY_CACHE = new Map(); // cid -> { mtimeMs, size, entryBytes, summaryItem }
let anatomyCacheTotalBytes = 0;
const ANATOMY_CACHE_MAX_ENTRIES = 24;
const ANATOMY_CACHE_MAX_BYTES = 256 * 1024;
const MAX_ASSISTANT_INLINE_BYTES = 32 * 1024;
const MAX_BRAIN_ARTIFACT_BYTES = 25 * 1024 * 1024;
const MAX_ANCESTOR_INLINE_BYTES = 64 * 1024;

export const RESEARCH_HANDOFF_VERBATIM_CLAUSE =
  '为避免大模型幻觉，现在读取这个聊天里面的内容，总结我们现在的工作，理解它，并且给我描述，确定你没有理解偏差，以及总结我们做到了哪里，未来的步骤还有哪些，后续的工作就在这个聊天进行了。';

const RESEARCH_WORKSPACE_RE = /\/research\b|\/experiments\b|\/papers\b|\/train\b|\/\.sci-skills\b|\/sci-skills/i;
const ATELIER_WORKSPACE_RE = /\/Olympus\b|\/muse-memory-hub\b|\/olympus-suite\b|\/ai-memory-hub\b/i;
const RESEARCH_TOPIC_RE =
  /三维重建|3d\s*gaussian|3dgs|nerf|球谐|spherical\s*harmonics|协方差|jacobian|几何修复|板片|缝合|garment|smpl|mesh|数学|回归分析|试验设计|实验设计|方差分析|anova|正交试验|数据挖掘|机器学习|深度学习|神经网络|统计|概率|矩阵|微积分|线性代数|定理|证明|推导|公式|latex|pdflatex|bibtex|springer|论文|arxiv|精读|复现|消融|ablation|benchmark|数据集|赛题|课程|备考|作业|考试|sci-skills|sciskill/i;
const ATELIER_TOPIC_RE =
  /olympus|奥林匹斯|万神|神殿|圆厅|rotunda|hestia|hermes|赫尔墨斯|prism|artemis|zeus|muse|缪斯|apollo|athena|hephaestus|ai-memory-hub|muse-memory-hub|记忆库|companion/i;

export function isResearchSessionForRelay({
  conversationId = '',
  title = '',
  workspaceUris = '',
  projectId = '',
  filePaths = [],
  sampleText = ''
} = {}) {
  if (conversationId) {
    const cleanCid = String(conversationId).trim().toLowerCase();
    try {
      const db = openHubDb();
      try {
        let wingOverride = '';
        try {
          const note = db
            .prepare(`SELECT wing_override FROM capsule_notes WHERE item_key = ?`)
            .get(`sess:gemini:${cleanCid}`);
          wingOverride = String(note?.wing_override || '').trim().toLowerCase();
        } catch {
          // optional capsule_notes lookup never blocks sessions query (closes N01)
        }

        const sess = db
          .prepare(`SELECT vault_tag, privacy_lock, cwd FROM sessions WHERE id = ?`)
          .get(`gemini:${cleanCid}`);
        if (
          sess?.vault_tag === 'personal_inner' ||
          Number(sess?.privacy_lock) === 1 ||
          wingOverride === 'sanctuary'
        ) {
          return false;
        }
        if (wingOverride) {
          return wingOverride === 'academy';
        }
        if (sess?.cwd) {
          workspaceUris = `${workspaceUris} ${sess.cwd}`;
        }
      } finally {
        db.close();
      }
    } catch {
      // fall through to path/topic heuristics
    }
  }

  const primaryWs = `${workspaceUris || ''} ${projectId || ''}`.replace(
    /\/Users\/[^/]+\/Documents\/Codex\/[^\s]*/gi,
    ''
  );
  if (RESEARCH_WORKSPACE_RE.test(primaryWs)) return true;
  if (ATELIER_WORKSPACE_RE.test(primaryWs)) return false;

  const filesBlob = Array.isArray(filePaths) ? filePaths.join(' ') : '';
  if (RESEARCH_WORKSPACE_RE.test(filesBlob)) return true;
  if (ATELIER_WORKSPACE_RE.test(filesBlob) && !RESEARCH_TOPIC_RE.test(title)) return false;

  const head = String(title || '');
  const body = String(sampleText || '').slice(0, 2000);
  const headRes = (head.match(new RegExp(RESEARCH_TOPIC_RE.source, 'gi')) || []).length * 4;
  const headAtel = (head.match(new RegExp(ATELIER_TOPIC_RE.source, 'gi')) || []).length * 4;
  const bodyRes = Math.min(6, (body.match(new RegExp(RESEARCH_TOPIC_RE.source, 'gi')) || []).length);
  const bodyAtel = Math.min(6, (body.match(new RegExp(ATELIER_TOPIC_RE.source, 'gi')) || []).length);

  const resScore = headRes + bodyRes;
  const atelScore = headAtel + bodyAtel;
  return resScore > 0 && resScore >= atelScore;
}

function buildRelayContinuationPrompt({ title, conversationId, relayFilePath, isResearch }) {
  const kindLabel = isResearch ? '科研窗口' : '窗口';
  return [
    `我们接续上一个${kindLabel}（《${title}》，会话 \`${conversationId}\`）继续推进。`,
    RESEARCH_HANDOFF_VERBATIM_CLAUSE,
    `1. 请先直接用 \`read_file\` 读取 MUSE 已提纯的「100% 用户原话 + 终版结论 + 磁盘真值索引」无损接力卷轴：\`${relayFilePath}\`（严禁读取原始 \`transcript*.jsonl\`）；`,
    `2. 对照卷轴第二节的磁盘现存终版文件只读核实当前状态（不要擅自执行修改操作，严禁只输出“已完整读取、已核对”之类的空洞回执）；`,
    `3. 承接上一窗口最后一轮收尾对话与结论，完整向我输出总结描述：① 你对当前工作的核心理解与已锁定边界（确认无理解偏差）；② 我们目前已经做了哪些事（已落盘成果与当前运行现状）；③ 后面还要做什么事（未来步骤与待推进选项），确认对齐后再继续后续工作。`
  ].join('\n');
}

function ensureRelaysDir() {
  const dir = getRelaysDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

function ensureArtifactsArchiveDir() {
  const dir = getArtifactsArchiveDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * 64 KiB streaming SHA-256 computation so verifying <= 25 MiB artifacts stays strictly within 48 MiB heap.
 */
function computeFileSha256Sync(filePath) {
  const fd = openSync(filePath, 'r');
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(64 * 1024);
  try {
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * Atomic file writer with fsync + read-back SHA-256 verification + mode 0600 (closes C07).
 */
function writeBufferAtomicVerifiedSync(targetPath, dataBuf, { backupPrev = false } = {}) {
  const parentDir = dirname(targetPath);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  }
  const expectedSha256 = sha256Hex(dataBuf);
  const tmpPath = `${targetPath}.tmp.${process.pid}`;
  let fd = -1;
  try {
    fd = openSync(tmpPath, 'w', 0o600);
    let offset = 0;
    while (offset < dataBuf.length) {
      offset += writeSync(fd, dataBuf, offset, dataBuf.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
    try { chmodSync(tmpPath, 0o600); } catch {}

    const actualSha256 = computeFileSha256Sync(tmpPath);
    if (actualSha256 !== expectedSha256) {
      throw new Error(`原子写入读回 SHA-256 校验不一致: ${targetPath}`);
    }

    if (backupPrev && existsSync(targetPath)) {
      try {
        const prevLst = lstatSync(targetPath);
        if (prevLst.isFile() && prevLst.size > 0) {
          const prevSha = computeFileSha256Sync(targetPath);
          const prevPath = `${targetPath}.prev`;
          if (prevSha !== expectedSha256 || !existsSync(prevPath)) {
            copyFileSync(targetPath, prevPath);
            try { chmodSync(prevPath, 0o600); } catch {}
          }
        }
      } catch {
        // non-fatal prev backup if previous file was unreadable
      }
    }

    renameSync(tmpPath, targetPath);
    try { chmodSync(targetPath, 0o600); } catch {}
    return expectedSha256;
  } catch (err) {
    if (fd !== -1) {
      try { closeSync(fd); } catch {}
    }
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

/**
 * 64 KiB streaming copy + fsync + post-copy SHA-256 verification (closes M06, C11).
 */
function copyFileAtomicVerifiedSync(srcPath, destPath) {
  const parentDir = dirname(destPath);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = `${destPath}.tmp.${process.pid}`;
  const buf = Buffer.allocUnsafe(64 * 1024);
  const srcHash = createHash('sha256');
  let rfd = -1;
  let wfd = -1;
  let bytesCopied = 0;
  try {
    rfd = openSync(srcPath, 'r');
    wfd = openSync(tmpPath, 'w', 0o600);
    while (true) {
      const n = readSync(rfd, buf, 0, buf.length, null);
      if (n <= 0) break;
      srcHash.update(buf.subarray(0, n));
      let off = 0;
      while (off < n) {
        off += writeSync(wfd, buf, off, n - off);
      }
      bytesCopied += n;
    }
    fsyncSync(wfd);
    closeSync(wfd);
    wfd = -1;
    closeSync(rfd);
    rfd = -1;
    try { chmodSync(tmpPath, 0o600); } catch {}

    const expectedSha256 = srcHash.digest('hex');
    const actualSha256 = computeFileSha256Sync(tmpPath);
    if (actualSha256 !== expectedSha256) {
      throw new Error(`归档拷贝读回 SHA-256 不一致: ${destPath}`);
    }
    renameSync(tmpPath, destPath);
    try { chmodSync(destPath, 0o600); } catch {}
    return { sha256: expectedSha256, bytes: bytesCopied };
  } catch (err) {
    if (rfd !== -1) { try { closeSync(rfd); } catch {} }
    if (wfd !== -1) { try { closeSync(wfd); } catch {} }
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

const IMPORTANT_JSONL_LINE_RE =
  /"USER_INPUT"|"userInput"|"PLANNER_RESPONSE"|"plannerResponse"|"MODEL_RESPONSE"|"ASSISTANT_RESPONSE"|"CHECKPOINT"|"checkpoint"/;

/**
 * Stateful UTF-8 low-memory chunked JSONL line reader (< 128 KB steady footprint, safe under --max-old-space-size=48).
 * Uses `StringDecoder('utf8')` across 64 KiB boundaries (zero U+FFFD split corruption), caps non-dialogue
 * tool-dump lines at `maxLineBytes` (2 MiB), and reports `{ count, corruptedLines, hasTrailingPartialLine, totalBytes }` (closes C06, C07, C11).
 */
export function streamJsonlFileSync(filePath, onObject, { maxLineBytes = 2 * 1024 * 1024 } = {}) {
  const emptyStats = {
    count: 0,
    corruptedLines: 0,
    hasTrailingPartialLine: false,
    totalBytes: 0,
    skippedOversizedLines: 0,
    valueOf() {
      return this.count;
    }
  };
  if (!existsSync(filePath)) return emptyStats;

  const fd = openSync(filePath, 'r');
  const chunkSize = 64 * 1024;
  const buf = Buffer.allocUnsafe(chunkSize);
  const decoder = new StringDecoder('utf8');
  const hardSafetyCeiling = Math.max(maxLineBytes * 6, 12 * 1024 * 1024);

  let leftover = '';
  let count = 0;
  let corruptedLines = 0;
  let hasTrailingPartialLine = false;
  let totalBytes = 0;
  let skippedOversizedLines = 0;
  let discardingCurrentLine = false;
  let discardingImportantOverflow = false;

  const consumeCompleteLines = () => {
    let nlIdx = leftover.indexOf('\n');
    while (nlIdx !== -1) {
      const rawLine = leftover.slice(0, nlIdx);
      leftover = leftover.slice(nlIdx + 1);
      const trimmed = rawLine.trim();
      if (trimmed) {
        let parsed;
        let parseOk = false;
        try {
          parsed = JSON.parse(trimmed);
          parseOk = true;
        } catch {
          corruptedLines += 1;
        }
        if (parseOk) {
          onObject(parsed, count);
          count += 1;
        }
      }
      nlIdx = leftover.indexOf('\n');
    }
  };

  try {
    while (true) {
      const bytesRead = readSync(fd, buf, 0, chunkSize, null);
      if (bytesRead <= 0) break;
      totalBytes += bytesRead;
      const chunkStr = decoder.write(buf.subarray(0, bytesRead));
      if (!chunkStr) continue;

      if (discardingCurrentLine) {
        const nlIdx = chunkStr.indexOf('\n');
        if (nlIdx === -1) {
          continue;
        }
        discardingCurrentLine = false;
        if (discardingImportantOverflow) {
          corruptedLines += 1;
          discardingImportantOverflow = false;
        } else {
          skippedOversizedLines += 1;
        }
        leftover = chunkStr.slice(nlIdx + 1);
      } else {
        leftover += chunkStr;
      }

      consumeCompleteLines();

      if (leftover.length > 0) {
        const approxBytes = Buffer.byteLength(leftover, 'utf8');
        if (approxBytes > maxLineBytes) {
          if (!IMPORTANT_JSONL_LINE_RE.test(leftover)) {
            leftover = '';
            discardingCurrentLine = true;
            discardingImportantOverflow = false;
          } else if (approxBytes > hardSafetyCeiling) {
            leftover = '';
            discardingCurrentLine = true;
            discardingImportantOverflow = true;
          }
        }
      }
    }

    const tailDecoded = decoder.end();
    if (discardingCurrentLine) {
      const nlIdx = tailDecoded.indexOf('\n');
      if (nlIdx === -1) {
        // EOF reached before newline on unterminated oversized line
        hasTrailingPartialLine = true;
        corruptedLines += 1;
        leftover = '';
      } else {
        discardingCurrentLine = false;
        if (discardingImportantOverflow) {
          corruptedLines += 1;
          discardingImportantOverflow = false;
        } else {
          skippedOversizedLines += 1;
        }
        leftover = tailDecoded.slice(nlIdx + 1);
      }
    } else if (tailDecoded) {
      leftover += tailDecoded;
    }

    consumeCompleteLines();

    const tail = leftover.trim();
    if (tail) {
      let parsed;
      let parseOk = false;
      try {
        parsed = JSON.parse(tail);
        parseOk = true;
      } catch {
        hasTrailingPartialLine = true;
        corruptedLines += 1;
      }
      if (parseOk) {
        onObject(parsed, count);
        count += 1;
      }
    }
  } finally {
    closeSync(fd);
  }

  return {
    count,
    corruptedLines,
    hasTrailingPartialLine,
    totalBytes,
    skippedOversizedLines,
    valueOf() {
      return this.count;
    }
  };
}

/**
 * Multi-window (< 2 ms typical, up to 4 MiB backward scan) tail probe with CHECKPOINT reset awareness (closes M05).
 */
export function fastReadLatestTokenWatermark(conversationId) {
  if (!isValidCanonicalUuid(conversationId)) return null;
  const cid = String(conversationId).trim().toLowerCase();
  const brainRoot = getBrainRoot();

  let tfPath = '';
  try {
    resolveContainedPath(brainRoot, cid);
    tfPath = resolveContainedPath(brainRoot, join(cid, '.system_generated', 'logs', 'transcript_full.jsonl'));
  } catch {
    return null;
  }
  if (!existsSync(tfPath)) return null;

  let st;
  try {
    st = statSync(tfPath);
  } catch {
    return null;
  }
  if (!st.size) return null;

  const WINDOW_BYTES = 128 * 1024;
  const MAX_LOOKBACK_BYTES = Math.min(st.size, 4 * 1024 * 1024);
  const MAX_CARRY_BYTES = 512 * 1024;

  let latestTokens = 0;
  let latestModel = '';
  let latestStep = -1;
  let foundPlanner = false;
  let sawCheckpointAfterLatestPlanner = false;

  const fd = openSync(tfPath, 'r');
  const readBuf = Buffer.allocUnsafe(WINDOW_BYTES);
  let carryHead = Buffer.alloc(0);
  let endPos = st.size;
  let scannedBytes = 0;

  try {
    while (endPos > 0 && scannedBytes < MAX_LOOKBACK_BYTES && !foundPlanner) {
      const toRead = Math.min(WINDOW_BYTES, endPos, MAX_LOOKBACK_BYTES - scannedBytes);
      const startPos = endPos - toRead;
      const n = readSync(fd, readBuf, 0, toRead, startPos);
      if (n <= 0) break;

      const slice = readBuf.subarray(0, n);
      const combined = carryHead.length > 0 ? Buffer.concat([slice, carryHead]) : slice;

      let linesBuf;
      if (startPos > 0) {
        const firstNl = combined.indexOf(0x0a);
        if (firstNl === -1) {
          if (combined.length <= MAX_CARRY_BYTES) {
            carryHead = Buffer.from(combined);
          } else {
            carryHead = Buffer.alloc(0);
          }
          endPos = startPos;
          scannedBytes += n;
          continue;
        }
        const headPart = combined.subarray(0, firstNl);
        carryHead = headPart.length <= MAX_CARRY_BYTES ? Buffer.from(headPart) : Buffer.alloc(0);
        linesBuf = combined.subarray(firstNl + 1);
      } else {
        carryHead = Buffer.alloc(0);
        linesBuf = combined;
      }

      const text = linesBuf.toString('utf8');
      const lines = text.split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;

        if (line.includes('"CHECKPOINT"') || line.includes('"checkpoint"')) {
          try {
            const cObj = JSON.parse(line);
            if (
              String(cObj.type || '').toUpperCase() === 'CHECKPOINT' ||
              cObj.step?.checkpoint ||
              cObj.checkpoint
            ) {
              sawCheckpointAfterLatestPlanner = true;
              continue;
            }
          } catch {}
        }

        if (
          !line.includes('"PLANNER_RESPONSE"') &&
          !line.includes('"plannerResponse"') &&
          !line.includes('"input_tokens"') &&
          !line.includes('"inputTokens"')
        ) {
          continue;
        }

        try {
          const obj = JSON.parse(line);
          const pr = obj.step?.plannerResponse ?? obj.plannerResponse ?? null;
          const isPlanner =
            String(obj.type || '').toUpperCase() === 'PLANNER_RESPONSE' ||
            Boolean(pr && typeof pr === 'object');
          if (!isPlanner) continue;
          const used =
            (Number(obj.input_tokens ?? obj.inputTokens ?? pr?.inputTokens ?? pr?.input_tokens ?? 0) || 0) +
            (Number(obj.cache_read_tokens ?? obj.cacheReadTokens ?? pr?.cacheReadTokens ?? pr?.cache_read_tokens ?? 0) || 0);
          if (used > 0) {
            latestTokens = used;
            latestModel = obj.model || pr?.model || '';
            latestStep = obj.step_index ?? obj.stepIndex ?? -1;
            foundPlanner = true;
            break;
          }
        } catch {
          // ignore malformed line during fast tail probe
        }
      }

      endPos = startPos;
      scannedBytes += n;
    }
  } finally {
    closeSync(fd);
  }

  if (!foundPlanner && !sawCheckpointAfterLatestPlanner) return null;

  const effectiveTokens = sawCheckpointAfterLatestPlanner ? 0 : latestTokens;
  const fillRatio = Math.round((effectiveTokens / CONTEXT_BUDGET_TOKENS) * 1000) / 1000;
  const fillPct = Math.round((effectiveTokens / CONTEXT_BUDGET_TOKENS) * 1000) / 10;
  const currentTier = fillRatio >= 0.90 ? 90 : fillRatio >= 0.72 ? 72 : fillRatio >= 0.55 ? 55 : 0;

  let checkpointResetDetected = sawCheckpointAfterLatestPlanner;
  try {
    const db = openHubDb();
    try {
      const cursorKey = `watermark_cursor:${cid}`;
      const tierKey = `relay_tier:${cid}`;
      const curRow = db.prepare(`SELECT value_json FROM hub_state WHERE key = ?`).get(cursorKey);
      const tierRow = db.prepare(`SELECT value_json FROM hub_state WHERE key = ?`).get(tierKey);

      let prevCursor = null;
      if (curRow?.value_json) {
        try { prevCursor = JSON.parse(curRow.value_json); } catch {}
      }
      const prevTier = tierRow ? Number(tierRow.value_json) || 0 : 0;

      if (
        prevCursor &&
        effectiveTokens > 0 &&
        Number(prevCursor.usedTokens) > 0 &&
        effectiveTokens < Number(prevCursor.usedTokens) * 0.7 &&
        effectiveTokens < 0.65 * CONTEXT_BUDGET_TOKENS
      ) {
        checkpointResetDetected = true;
      }
      if (prevTier >= 90 && effectiveTokens < 0.65 * CONTEXT_BUDGET_TOKENS) {
        checkpointResetDetected = true;
      }

      const cursorChanged =
        !prevCursor ||
        prevCursor.transcriptBytes !== st.size ||
        prevCursor.usedTokens !== effectiveTokens ||
        Boolean(prevCursor.sawCheckpointTail) !== sawCheckpointAfterLatestPlanner;

      if (cursorChanged || (checkpointResetDetected && prevTier !== currentTier)) {
        const nowIso = new Date().toISOString();
        const nextCursor = {
          usedTokens: effectiveTokens,
          rawLatestPlannerTokens: latestTokens,
          peakTokens: Math.max(Number(prevCursor?.peakTokens) || 0, latestTokens),
          stepIndex: latestStep,
          transcriptBytes: st.size,
          sawCheckpointTail: sawCheckpointAfterLatestPlanner,
          currentTier,
          updatedAt: nowIso
        };
        db.prepare(`
          INSERT INTO hub_state (key, value_json, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
        `).run(cursorKey, JSON.stringify(nextCursor), nowIso);

        if (checkpointResetDetected && prevTier > currentTier) {
          db.prepare(`
            INSERT INTO hub_state (key, value_json, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
          `).run(tierKey, String(currentTier), nowIso);
        }
      }
    } finally {
      db.close();
    }
  } catch {
    // non-fatal cursor sync
  }

  return {
    conversationId: cid,
    usedTokens: effectiveTokens,
    rawLatestPlannerTokens: latestTokens,
    checkpointResetDetected,
    currentTier,
    budgetTokens: CONTEXT_BUDGET_TOKENS,
    fillRatio,
    fillPct,
    model: latestModel,
    stepIndex: latestStep,
    transcriptBytes: st.size
  };
}

function detectDaemonTaskNumsSync(cid, candidateNums, brainRoot) {
  const daemonNums = new Set();
  if (!candidateNums || candidateNums.size === 0) return daemonNums;

  let logPath = '';
  for (const rel of [
    join(cid, '.system_generated', 'logs', 'transcript_full.jsonl'),
    join(cid, '.system_generated', 'logs', 'transcript.jsonl')
  ]) {
    try {
      const p = resolveContainedPath(brainRoot, rel);
      if (existsSync(p)) {
        logPath = p;
        break;
      }
    } catch {}
  }
  if (!logPath) return daemonNums;

  const pendingDaemonQueue = []; // boolean[] for run_command / schedule calls in execution order
  const taskIdRe = new RegExp(`${cid.replace(/-/g, '\\-')}/task-(\\d+)`, 'g');

  try {
    streamJsonlFileSync(logPath, (obj) => {
      if (!obj || typeof obj !== 'object') return;
      const stepIdx = obj.step_index ?? obj.stepIndex;
      const classified = classifyTranscriptStep(obj);

      if (classified.kind === 'planner' && Array.isArray(classified.toolCalls)) {
        for (const tc of classified.toolCalls) {
          const rawName = String(tc?.name || tc?.toolName || '');
          const name = rawName.replace(/^.*:/, '');
          if (name !== 'run_command' && name !== 'schedule') continue;
          let args = tc.args || tc.arguments || {};
          if (typeof args === 'string') {
            try { args = JSON.parse(args); } catch { args = {}; }
          }
          const isDaemon = Boolean(args?.IsDaemon === true || args?.isDaemon === true);
          pendingDaemonQueue.push(isDaemon);
          if (isDaemon && Number.isInteger(Number(stepIdx))) {
            const directStr = String(Number(stepIdx));
            const nextStr = String(Number(stepIdx) + 1);
            if (candidateNums.has(directStr)) daemonNums.add(directStr);
            if (candidateNums.has(nextStr) && classified.toolCalls.length === 1) {
              daemonNums.add(nextStr);
            }
          }
        }
        return;
      }

      const serialized = JSON.stringify(obj);
      if (serialized.includes(`${cid}/task-`)) {
        let m;
        taskIdRe.lastIndex = 0;
        while ((m = taskIdRe.exec(serialized)) !== null) {
          const numStr = m[1];
          const queuedIsDaemon = pendingDaemonQueue.length > 0 ? pendingDaemonQueue.shift() : false;
          const inlineDaemon = /"(?:IsDaemon|isDaemon)"\s*:\s*true/.test(serialized);
          if ((queuedIsDaemon || inlineDaemon) && candidateNums.has(numStr)) {
            daemonNums.add(numStr);
          }
        }
      } else if (
        pendingDaemonQueue.length > 0 &&
        (serialized.includes('Command exited with code') ||
          serialized.includes('Scheduled one-shot timer') ||
          serialized.includes('Scheduled cron'))
      ) {
        // Synchronous completion consumed one run_command / schedule slot without background task-N
        pendingDaemonQueue.shift();
      }
    });
  } catch {
    // non-fatal daemon scan
  }

  return daemonNums;
}

/**
 * Synchronous local filesystem inspection (`< 2 ms`, zero network RPCs) of Antigravity's
 * `.system_generated/{tasks,steps,messages,subagents}` to detect unfinished async actions
 * before sealing a relay scroll or spawning a successor window.
 */
export function inspectConversationAsyncActivitySync(
  conversationId,
  { brainRoot = getBrainRoot(), nowMs = Date.now() } = {}
) {
  const empty = {
    quiescentLocal: true,
    inFlightTasks: [],
    pendingHighPriorityWakeups: [],
    recentWakeupTransition: false,
    aliveSubagentIds: []
  };
  if (!isValidCanonicalUuid(conversationId)) return empty;
  const cid = String(conversationId).trim().toLowerCase();

  let sgDir = '';
  try {
    resolveContainedPath(brainRoot, cid);
    sgDir = resolveContainedPath(brainRoot, join(cid, '.system_generated'));
  } catch {
    return empty;
  }
  if (!existsSync(sgDir)) return empty;

  const messagesDir = join(sgDir, 'messages');
  const tasksDir = join(sgDir, 'tasks');
  const stepsDir = join(sgDir, 'steps');
  const subagentsDir = join(sgDir, 'subagents');

  let transcriptMtimeMs = 0;
  for (const lf of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const lp = join(sgDir, 'logs', lf);
    try {
      if (existsSync(lp)) {
        const lst = statSync(lp);
        if (lst.mtimeMs > transcriptMtimeMs) transcriptMtimeMs = lst.mtimeMs;
      }
    } catch {}
  }

  const terminalTaskSenders = new Set();
  const msgMetaById = new Map();
  let latestSystemStopMs = 0;
  let latestHighPrioMsgMtimeMs = 0;

  if (existsSync(messagesDir)) {
    try {
      for (const fname of readdirSync(messagesDir)) {
        if (!fname.endsWith('.json') || fname === 'read.json') continue;
        const full = join(messagesDir, fname);
        try {
          const mst = statSync(full);
          const msg = JSON.parse(readFileSync(full, 'utf8'));
          const id = String(msg?.id || fname.slice(0, -5));
          const sender = String(msg?.sender || '');
          const prio = String(msg?.priority || '');
          const content = String(msg?.content || '');
          const title = String(msg?.renderDetails?.messageTitle || '');
          const tsMs = Date.parse(msg?.timestamp || '') || mst.mtimeMs || 0;

          msgMetaById.set(id, { sender, prio, tsMs, mtimeMs: mst.mtimeMs });

          if (content.includes('All your subagents and background tasks have been stopped')) {
            if (tsMs > latestSystemStopMs) latestSystemStopMs = tsMs;
          }

          if (sender.startsWith(`${cid}/task-`)) {
            const isIntermediateRunningNotice =
              content.startsWith('Background command is still running after ') ||
              /Notification timeout reached$/i.test(title);
            if (!isIntermediateRunningNotice) {
              terminalTaskSenders.add(sender);
            }
          }

          if (prio === 'MESSAGE_PRIORITY_HIGH' && sender && sender !== 'user' && sender !== 'system') {
            const effMs = Math.max(tsMs, mst.mtimeMs || 0);
            if (effMs > latestHighPrioMsgMtimeMs) latestHighPrioMsgMtimeMs = effMs;
          }
        } catch {
          // ignore transient partial write
        }
      }
    } catch {}
  }

  const pendingHighPriorityWakeups = [];
  const undeliveredDir = join(messagesDir, 'undelivered');
  if (existsSync(undeliveredDir)) {
    try {
      for (const uid of readdirSync(undeliveredDir)) {
        if (!uid || uid.startsWith('.')) continue;
        const meta = msgMetaById.get(uid);
        if (meta) {
          // Low-priority system/cancellation notices sit in undelivered without waking idle chats
          if (meta.prio !== 'MESSAGE_PRIORITY_LOW' && meta.sender !== 'system') {
            pendingHighPriorityWakeups.push(uid);
          }
        } else {
          try {
            const ust = statSync(join(undeliveredDir, uid));
            if (nowMs - ust.mtimeMs < 10_000) {
              pendingHighPriorityWakeups.push(uid);
            }
          } catch {}
        }
      }
    } catch {}
  }

  // Guard the sub-second transition window right after a high-priority task/subagent wakeup arrives
  // before the parent conversation flips to RUN_STATE_RUNNING or appends its wakeup transcript step:
  const recentWakeupTransition = Boolean(
    latestHighPrioMsgMtimeMs > 0 &&
      nowMs - latestHighPrioMsgMtimeMs >= -1000 &&
      nowMs - latestHighPrioMsgMtimeMs < 900 &&
      transcriptMtimeMs <= latestHighPrioMsgMtimeMs + 50
  );

  const unresolvedCandidateNums = new Set();
  if (existsSync(tasksDir)) {
    try {
      for (const tf of readdirSync(tasksDir)) {
        const m = tf.match(/^task-(\d+)\.log$/);
        if (!m) continue;
        const num = m[1];
        const senderKey = `${cid}/task-${num}`;
        if (terminalTaskSenders.has(senderKey)) continue;

        const stepOutPath = join(stepsDir, num, 'output.txt');
        if (existsSync(stepOutPath)) {
          try {
            const stOut = statSync(stepOutPath);
            if (stOut.isFile()) {
              let head = '';
              if (stOut.size > 0) {
                const fd = openSync(stepOutPath, 'r');
                try {
                  const b = Buffer.alloc(Math.min(96, stOut.size));
                  const n = readSync(fd, b, 0, b.length, 0);
                  head = b.subarray(0, n).toString('utf8');
                } finally {
                  closeSync(fd);
                }
              }
              if (!head.startsWith('Tool is running as a background task')) {
                continue;
              }
            }
          } catch {}
        }

        try {
          const tst = statSync(join(tasksDir, tf));
          const taskStartOrWriteMs = Math.min(tst.birthtimeMs || tst.mtimeMs, tst.mtimeMs);
          if (latestSystemStopMs > 0 && taskStartOrWriteMs <= latestSystemStopMs + 250) {
            continue;
          }
        } catch {}

        unresolvedCandidateNums.add(num);
      }
    } catch {}
  }

  let inFlightTasks = [];
  if (unresolvedCandidateNums.size > 0) {
    const daemonNums = detectDaemonTaskNumsSync(cid, unresolvedCandidateNums, brainRoot);
    inFlightTasks = [...unresolvedCandidateNums]
      .filter((num) => !daemonNums.has(num))
      .sort((a, b) => Number(a) - Number(b))
      .map((num) => `task-${num}`);
  }

  const aliveSubagentIds = [];
  if (existsSync(subagentsDir)) {
    try {
      for (const sf of readdirSync(subagentsDir)) {
        if (!sf.endsWith('.json')) continue;
        try {
          const entry = JSON.parse(readFileSync(join(subagentsDir, sf), 'utf8'));
          const subState = String(entry?.state || '');
          const subCid = String(entry?.conversationId || '').trim().toLowerCase();
          if (subState !== 'SUBAGENT_STATE_KILLED' && isValidCanonicalUuid(subCid)) {
            aliveSubagentIds.push(subCid);
          }
        } catch {}
      }
    } catch {}
  }

  const quiescentLocal =
    inFlightTasks.length === 0 &&
    pendingHighPriorityWakeups.length === 0 &&
    !recentWakeupTransition;

  return {
    quiescentLocal,
    inFlightTasks,
    pendingHighPriorityWakeups,
    recentWakeupTransition,
    aliveSubagentIds
  };
}

/**
 * Full Quiescent Idle check combining local `.system_generated` task/wakeup state
 * with live Language Server `GetConversation` checks on any `SUBAGENT_STATE_ALIVE` subagents.
 * Idle finished subagents (`RUN_STATE_IDLE`) do NOT block; only actively `RUN_STATE_RUNNING` subagents block.
 */
export async function inspectConversationQuiescence(
  conversationId,
  { ls = null, lsCandidates = null, brainRoot = getBrainRoot(), nowMs = Date.now() } = {}
) {
  const local = inspectConversationAsyncActivitySync(conversationId, { brainRoot, nowMs });
  const runningSubagents = [];

  if (local.aliveSubagentIds.length > 0) {
    const targets =
      Array.isArray(lsCandidates) && lsCandidates.length > 0
        ? lsCandidates
        : ls
          ? [ls]
          : discoverAntigravityLanguageServerCandidates();

    if (targets.length > 0) {
      for (const subCid of local.aliveSubagentIds) {
        let subConv = null;
        for (const target of targets) {
          try {
            const resp = await fetch(`${target.baseUrl}/GetConversation`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Connect-Protocol-Version': '1',
                'x-antigravity-csrf-token': target.csrfToken
              },
              body: JSON.stringify({ conversationId: subCid }),
              signal: AbortSignal.timeout(2500)
            });
            if (resp.ok) {
              subConv = await resp.json();
              break;
            }
          } catch {}
        }
        const subRunState = String(subConv?.state?.runState || '');
        if (subRunState === 'RUN_STATE_RUNNING') {
          runningSubagents.push(subCid);
        }
      }
    }
  }

  const blockingReasons = [
    ...local.inFlightTasks.map((t) => `task:${t}`),
    ...runningSubagents.map((s) => `subagent:${s.slice(0, 8)}`),
    ...local.pendingHighPriorityWakeups.map((m) => `wakeup:${m.slice(0, 8)}`),
    ...(local.recentWakeupTransition ? ['wakeup_transition'] : [])
  ];

  return {
    quiescent: blockingReasons.length === 0,
    inFlightTasks: local.inFlightTasks,
    runningSubagents,
    pendingHighPriorityWakeups: local.pendingHighPriorityWakeups,
    recentWakeupTransition: local.recentWakeupTransition,
    blockingReasons
  };
}

/**
 * Lossless verbatim user prompt extractor (closes C06):
 * 1. Extracts ALL `<USER_REQUEST>...</USER_REQUEST>` blocks (joining multiple blocks with `\n\n`);
 * 2. Strips ONLY the single outer framing newline `<USER_REQUEST>\r?\n` and `\r?\n</USER_REQUEST>` added by the wrapper;
 * 3. Preserves 100% of leading/trailing spaces, indentation, blank lines, and genuinely empty `""` inputs (NEVER `.trim()`!);
 * 4. Applies `redactSecretsWithCount` and returns `{ text, redactionsCount, sha256, bytes }`.
 */
function extractVerbatimUserPrompt(rawContent = '') {
  const src = String(rawContent ?? '');
  const blocks = [];
  const re = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const inner = m[1].replace(/^\r?\n/, '').replace(/\r?\n$/, '');
    blocks.push(inner);
  }

  let extracted;
  if (blocks.length > 0) {
    extracted = blocks.join('\n\n');
  } else {
    extracted = src
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>\r?\n?/g, '')
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>\r?\n?/g, '')
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>\r?\n?/g, '');
  }

  const redacted = redactSecretsWithCount(extracted);
  return {
    text: redacted.text,
    redactionsCount: redacted.count,
    sha256: sha256Hex(redacted.text),
    bytes: Buffer.byteLength(redacted.text, 'utf8')
  };
}

function extractTextFromItemsOrContent(val) {
  if (typeof val === 'string') return { found: true, text: val };
  if (Array.isArray(val)) {
    const parts = [];
    let foundTextProp = false;
    for (const it of val) {
      if (typeof it === 'string') {
        foundTextProp = true;
        parts.push(it);
      } else if (it && typeof it === 'object') {
        if (typeof it.text === 'string') {
          foundTextProp = true;
          parts.push(it.text);
        } else if (typeof it.userResponse === 'string') {
          foundTextProp = true;
          parts.push(it.userResponse);
        } else if (typeof it.content === 'string') {
          foundTextProp = true;
          parts.push(it.content);
        } else if (it.item && typeof it.item.text === 'string') {
          foundTextProp = true;
          parts.push(it.item.text);
        }
      }
    }
    if (foundTextProp) {
      return { found: true, text: parts.length <= 1 ? (parts[0] ?? '') : parts.join('\n') };
    }
  }
  return { found: false, text: '' };
}

function unwrapArgString(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return val;
}

/**
 * Classifies all Antigravity JSONL event shapes across flat logs & nested `step` logs (closes C06).
 */
function classifyTranscriptStep(obj) {
  if (!obj || typeof obj !== 'object') return { kind: 'other' };
  const t = String(obj.type || obj.step?.type || '').toUpperCase();
  const src = String(obj.source || obj.role || '').toLowerCase();

  if (t === 'CHECKPOINT' || t.includes('CHECKPOINT') || obj.step?.checkpoint || obj.checkpoint) {
    return { kind: 'checkpoint' };
  }

  const ui = obj.step?.userInput ?? obj.userInput ?? null;
  if (t === 'SYSTEM_MESSAGE' || (src === 'system' && !ui)) {
    return { kind: 'system' };
  }

  const isUserEvent =
    Boolean(ui && typeof ui === 'object') ||
    t === 'USER_INPUT' ||
    t === 'CORTEX_STEP_TYPE_USER_INPUT' ||
    (src === 'user' && t !== 'SYSTEM_MESSAGE');

  if (isUserEvent) {
    let rawUserStr = '';
    let matchedField = false;
    if (ui && typeof ui === 'object') {
      if (Array.isArray(ui.items) && ui.items.length > 0) {
        const res = extractTextFromItemsOrContent(ui.items);
        if (res.found) {
          rawUserStr = res.text;
          matchedField = true;
        }
      }
      if (!matchedField && typeof ui.userResponse === 'string') {
        rawUserStr = ui.userResponse;
        matchedField = true;
      }
      if (!matchedField && typeof ui.text === 'string') {
        rawUserStr = ui.text;
        matchedField = true;
      }
      if (!matchedField && ui.content !== undefined) {
        const res = extractTextFromItemsOrContent(ui.content);
        if (res.found) {
          rawUserStr = res.text;
          matchedField = true;
        }
      }
    }
    if (!matchedField) {
      if (obj.content !== undefined) {
        const res = extractTextFromItemsOrContent(obj.content);
        if (res.found) {
          rawUserStr = res.text;
          matchedField = true;
        }
      }
      if (!matchedField && typeof obj.userResponse === 'string') {
        rawUserStr = obj.userResponse;
        matchedField = true;
      }
      if (!matchedField && typeof obj.text === 'string') {
        rawUserStr = obj.text;
        matchedField = true;
      }
    }

    // Ignore pure system-injected envelopes that explicitly state they were not sent by the user
    if (
      rawUserStr.includes('<SYSTEM_MESSAGE>') &&
      !rawUserStr.includes('<USER_REQUEST>') &&
      rawUserStr.includes('not actually sent by the user')
    ) {
      return { kind: 'system' };
    }

    return { kind: 'user', rawText: rawUserStr };
  }

  const pr = obj.step?.plannerResponse ?? obj.plannerResponse ?? null;
  const isPlannerEvent =
    Boolean(pr && typeof pr === 'object') ||
    t === 'PLANNER_RESPONSE' ||
    t === 'MODEL_RESPONSE' ||
    t === 'ASSISTANT_RESPONSE' ||
    t === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' ||
    ((src === 'model' || src === 'assistant') && !t);

  if (isPlannerEvent) {
    const rawReply =
      (typeof pr?.modifiedResponse === 'string' && pr.modifiedResponse.length > 0 ? pr.modifiedResponse : undefined) ??
      (typeof pr?.response === 'string' ? pr.response : undefined) ??
      (typeof pr?.text === 'string' ? pr.text : undefined) ??
      (typeof pr?.content === 'string' ? pr.content : undefined) ??
      (typeof obj.modifiedResponse === 'string' && obj.modifiedResponse.length > 0 ? obj.modifiedResponse : undefined) ??
      (typeof obj.content === 'string' ? obj.content : undefined) ??
      (typeof obj.response === 'string' ? obj.response : undefined) ??
      (typeof obj.text === 'string' ? obj.text : '') ??
      '';

    const toolCalls = Array.isArray(obj.tool_calls)
      ? obj.tool_calls
      : Array.isArray(obj.toolCalls)
        ? obj.toolCalls
        : Array.isArray(pr?.toolCalls)
          ? pr.toolCalls
          : Array.isArray(pr?.tool_calls)
            ? pr.tool_calls
            : [];

    const inputTokens =
      Number(obj.input_tokens ?? obj.inputTokens ?? pr?.inputTokens ?? pr?.input_tokens ?? obj.metadata?.inputTokens ?? 0) || 0;
    const cacheReadTokens =
      Number(
        obj.cache_read_tokens ??
          obj.cacheReadTokens ??
          pr?.cacheReadTokens ??
          pr?.cache_read_tokens ??
          obj.metadata?.cacheReadTokens ??
          0
      ) || 0;

    return {
      kind: 'planner',
      rawReply,
      toolCalls,
      ctxTokens: inputTokens + cacheReadTokens,
      model: String(obj.model || pr?.model || ''),
      status: String(obj.status || pr?.status || '')
    };
  }

  return { kind: 'tool_or_step', type: t };
}

function buildPreviewWithClosedFences(text = '', maxLines = 20) {
  const lines = String(text || '').split(/\r?\n/).slice(0, maxLines);
  let openFenceMarker = '';
  for (const line of lines) {
    const m = line.match(/^\s*(`{3,}|~{3,})/);
    if (m) {
      const ch = m[1][0];
      if (!openFenceMarker) {
        openFenceMarker = m[1];
      } else if (openFenceMarker[0] === ch && m[1].length >= openFenceMarker.length) {
        openFenceMarker = '';
      }
    }
  }
  if (openFenceMarker) {
    lines.push(openFenceMarker);
  }
  return lines.join('\n');
}

function estimateTokensFromChars(text = '') {
  if (!text) return 0;
  let cjk = 0;
  let ascii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) cjk += 1;
    else ascii += 1;
  }
  return Math.ceil(cjk * 0.65 + ascii * 0.28);
}

export function loadConversationSummariesMap(limit = 40) {
  const map = new Map();
  const summariesDbPath = getSummariesDbPath();
  if (!existsSync(summariesDbPath)) return map;
  let db;
  try {
    db = new DatabaseSync(summariesDbPath, { open: true });
    const rows = db.prepare(`
      SELECT conversation_id, title, step_count, last_modified_time, workspace_uris, parent_conversation_id, agent_name
      FROM conversation_summaries
      WHERE parent_conversation_id = ''
      ORDER BY last_modified_time DESC
      LIMIT ?
    `).all(limit);
    for (const r of rows) {
      map.set(r.conversation_id, {
        conversationId: r.conversation_id,
        title: r.title || `会话 ${r.conversation_id.slice(0, 8)}`,
        stepCount: r.step_count || 0,
        lastModifiedTime: r.last_modified_time || '',
        workspaceUris: r.workspace_uris || ''
      });
    }
  } catch {
    // ignore sqlite lock/read errors
  } finally {
    try { db?.close(); } catch {}
  }
  return map;
}

function scanBrainDeliverablesSync(convDir, touchedFilesMap = new Map()) {
  const deliverables = [];
  let unarchivableSymlinks = 0;
  if (!existsSync(convDir)) return { deliverables, unarchivableSymlinks };

  const walk = (dirPath) => {
    let entries = [];
    try {
      entries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (
        ent.name === '.system_generated' ||
        ent.name === '.user_uploaded' ||
        ent.name === '.DS_Store'
      ) {
        continue;
      }
      const full = join(dirPath, ent.name);
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        unarchivableSymlinks += 1;
        continue;
      }
      if (lst.isDirectory()) {
        walk(full);
      } else if (lst.isFile()) {
        const relPath = relative(convDir, full);
        const touchInfo = touchedFilesMap.get(full);
        deliverables.push({
          path: full,
          relativePath: relPath,
          name: basename(full),
          bytes: lst.size,
          edits: touchInfo?.edits || 1,
          mtime: lst.mtime.toISOString()
        });
      }
    }
  };

  walk(convDir);
  return { deliverables, unarchivableSymlinks };
}

/**
 * Full streaming anatomy of a single Antigravity conversation:
 * separates pure human-AI dialogue from construction waste (code rewrites, raw reads, shell logs, trial images).
 */
export function inspectConversation(conversationId, summaryMeta = null) {
  const cid = assertCanonicalUuid(conversationId);
  const brainRoot = getBrainRoot();
  const relaysDir = ensureRelaysDir();

  const convDir = resolveContainedPath(brainRoot, cid);
  const tfPath = resolveContainedPath(brainRoot, join(cid, '.system_generated', 'logs', 'transcript_full.jsonl'));
  const tcPath = resolveContainedPath(brainRoot, join(cid, '.system_generated', 'logs', 'transcript.jsonl'));
  const targetLog = existsSync(tfPath) ? tfPath : (existsSync(tcPath) ? tcPath : '');

  if (!targetLog) return null;

  let logSize = 0;
  let mtimeIso = '';
  try {
    const st = statSync(targetLog);
    logSize = st.size;
    mtimeIso = st.mtime.toISOString();
  } catch {
    return null;
  }

  let peakTokens = 0;
  let latestTokens = 0;
  let initialBaseTokens = 0;
  let checkpoints = 0;
  let modelName = '';
  let stepTotal = 0;

  // Attribution buckets
  const buckets = {
    systemBase: 0,
    codeWrite: 0,
    fileRead: 0,
    terminalShell: 0,
    mediaInspect: 0,
    transcriptDump: 0,
    subagentClean: 0,
    dialogueAndTurn: 0
  };

  let prevCtx = null;
  let pendingCategories = [];
  let fullWriteWarnings = 0;
  let totalRedactedSecretsCount = 0;

  const dialogueTurns = [];
  let currentTurn = null;
  const touchedFilesMap = new Map(); // path -> { op, edits }

  const finalizeCurrentTurn = (turn) => {
    if (!turn) return;
    const replyRedacted = redactSecretsWithCount(turn.rawAssistantFinalReply || '');
    turn.assistantFinalReply = replyRedacted.text;
    turn.assistantBytes = Buffer.byteLength(replyRedacted.text, 'utf8');
    turn.assistantSha256 = replyRedacted.text ? sha256Hex(replyRedacted.text) : '';
    turn.assistantRedactionsCount = replyRedacted.count;
    turn.redactionsCount = turn.userRedactionsCount + replyRedacted.count;
    totalRedactedSecretsCount += turn.redactionsCount;
    turn.status = turn.hasAssistantReply && !turn.hasActivityAfterLastReply ? 'completed' : 'in_progress';
    delete turn.rawAssistantFinalReply;
    dialogueTurns.push(turn);
  };

  const streamStats = streamJsonlFileSync(targetLog, (obj) => {
    stepTotal += 1;
    const classified = classifyTranscriptStep(obj);

    if (classified.kind === 'checkpoint') {
      checkpoints += 1;
      prevCtx = null;
      pendingCategories = [];
      return;
    }

    if (classified.kind === 'system') {
      return;
    }

    if (classified.kind === 'user') {
      if (currentTurn) finalizeCurrentTurn(currentTurn);
      const userInfo = extractVerbatimUserPrompt(classified.rawText);
      currentTurn = {
        stepIndex: obj.step_index ?? obj.stepIndex ?? stepTotal,
        createdAt: obj.created_at || obj.createdAt || '',
        userVerbatim: userInfo.text,
        userBytes: userInfo.bytes,
        userSha256: userInfo.sha256,
        userRedactionsCount: userInfo.redactionsCount,
        rawAssistantFinalReply: '',
        assistantFinalReply: '',
        assistantBytes: 0,
        assistantSha256: '',
        assistantRedactionsCount: 0,
        redactionsCount: userInfo.redactionsCount,
        toolsUsedCount: 0,
        hasAssistantReply: false,
        hasActivityAfterLastReply: false,
        status: 'in_progress'
      };
      return;
    }

    if (classified.kind === 'planner') {
      if (classified.model) modelName = classified.model;
      const ctx = classified.ctxTokens;
      if (ctx > 0) {
        latestTokens = ctx;
        if (ctx > peakTokens) peakTokens = ctx;
        if (initialBaseTokens === 0) initialBaseTokens = ctx;

        if (prevCtx === null) {
          buckets.systemBase += ctx;
        } else {
          const delta = Math.max(0, ctx - prevCtx);
          if (pendingCategories.length === 0) {
            buckets.dialogueAndTurn += delta;
          } else {
            const share = delta / pendingCategories.length;
            for (const cat of pendingCategories) {
              buckets[cat] = (buckets[cat] || 0) + share;
            }
          }
        }
        prevCtx = ctx;
        pendingCategories = [];
      }

      const toolCalls = classified.toolCalls;
      const rawVisible = String(classified.rawReply ?? '');
      const hasVisibleText = rawVisible.trim().length > 0;
      const stepRunningOrIncomplete = /^(RUNNING|IN_PROGRESS|PENDING|CANCEL)/i.test(classified.status || '');

      let meaningfulToolCallsInStep = 0;
      for (const tc of toolCalls) {
        const rawName = String(tc.name || tc.toolName || '');
        const name = rawName.replace(/^.*:/, '');
        if (name === 'update_focus' || name === 'update_steps') continue;
        meaningfulToolCallsInStep += 1;
        if (currentTurn) currentTurn.toolsUsedCount += 1;

        let args = tc.args || tc.arguments || {};
        if (typeof args === 'string') {
          try { args = JSON.parse(args); } catch { args = {}; }
        }
        const filePath = unwrapArgString(
          String(args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.file_path ?? '')
        );

        if (name === 'read_file' || name === 'view_file') {
          const ext = extname(filePath).toLowerCase();
          if (IMAGE_MEDIA_EXTS.has(ext)) {
            pendingCategories.push('mediaInspect');
          } else if (
            filePath.includes('/brain/') &&
            (filePath.includes('transcript') || /dialogue_|prev_dialogue/i.test(filePath))
          ) {
            pendingCategories.push('transcriptDump');
          } else {
            pendingCategories.push('fileRead');
          }
        } else if (name === 'write_file' || name === 'edit_file' || name === 'create_file') {
          pendingCategories.push('codeWrite');
          const contentStr = unwrapArgString(String(args.Content ?? args.content ?? ''));
          if ((name === 'write_file' || name === 'create_file') && contentStr.length > 16000) {
            fullWriteWarnings += 1;
          }
          if (filePath && !filePath.includes('/.system_generated/')) {
            const prev = touchedFilesMap.get(filePath) || { op: name, edits: 0 };
            prev.op = name;
            prev.edits += 1;
            touchedFilesMap.set(filePath, prev);
          }
        } else if (name === 'run_command') {
          pendingCategories.push('terminalShell');
        } else if (name === 'invoke_subagent' || name === 'send_message') {
          pendingCategories.push('subagentClean');
        } else {
          pendingCategories.push('fileRead');
        }
      }

      if (currentTurn) {
        if (hasVisibleText) {
          currentTurn.rawAssistantFinalReply = rawVisible;
          currentTurn.hasAssistantReply = true;
          currentTurn.hasActivityAfterLastReply =
            meaningfulToolCallsInStep > 0 || stepRunningOrIncomplete;
        } else if (meaningfulToolCallsInStep > 0 || stepRunningOrIncomplete) {
          currentTurn.hasActivityAfterLastReply = true;
        }
      }
      return;
    }

    if (classified.kind === 'tool_or_step' && currentTurn) {
      currentTurn.hasActivityAfterLastReply = true;
    }
  });

  if (currentTurn) finalizeCurrentTurn(currentTurn);

  // Measure pure dialogue tokens (100% verbatim user prompts + untruncated final replies)
  const pureDialogueTokens = dialogueTurns.reduce(
    (acc, t) =>
      acc +
      estimateTokensFromChars(t.userVerbatim) +
      estimateTokensFromChars(t.assistantFinalReply),
    0
  );

  // Honest token metrics (closes N05): never fabricate reduction/waste percentages when peakTokens === 0!
  const observedPeakTokens = Math.max(peakTokens, latestTokens);
  let wasteTokens = null;
  let wastePct = null;
  let purePct = null;
  if (observedPeakTokens > 0) {
    wasteTokens = Math.max(0, observedPeakTokens - pureDialogueTokens);
    wastePct = Math.min(99.9, Math.max(0, Math.round((wasteTokens / observedPeakTokens) * 1000) / 10));
    purePct = Math.round((100 - wastePct) * 10) / 10;
  }

  // Verify live disk truth files (complete untruncated workspace list + scanned brain/<cid>/ deliverables, closes M06)
  const liveWorkspaceFiles = [];
  for (const [fPath, info] of touchedFilesMap.entries()) {
    if (fPath.startsWith(convDir + '/') || fPath.includes('/antigravity/brain/')) {
      continue;
    }
    if (!existsSync(fPath)) continue;
    try {
      const lst = lstatSync(fPath);
      if (!lst.isFile()) continue;
      liveWorkspaceFiles.push({
        path: fPath,
        name: basename(fPath),
        bytes: lst.size,
        edits: info.edits,
        mtime: lst.mtime.toISOString()
      });
    } catch {
      // ignore unreadable workspace path
    }
  }

  const { deliverables: liveScratchFiles, unarchivableSymlinks } = scanBrainDeliverablesSync(
    convDir,
    touchedFilesMap
  );

  const effectiveTruthFiles = liveWorkspaceFiles.length > 0 ? liveWorkspaceFiles : liveScratchFiles;
  const relayFilePath = resolveContainedPath(relaysDir, `${cid}.md`);

  const firstNonEmptyPrompt = dialogueTurns.find((t) => t.userVerbatim.trim().length > 0)?.userVerbatim || '';
  const fallbackTitle =
    firstNonEmptyPrompt.trim().slice(0, 34).replace(/\s+/g, ' ') || `会话 ${cid.slice(0, 8)}`;

  return {
    conversationId: cid,
    shortId: cid.slice(0, 8),
    title: summaryMeta?.title || fallbackTitle,
    updatedAt: summaryMeta?.lastModifiedTime || mtimeIso,
    workspaceUris: summaryMeta?.workspaceUris || '',
    model: modelName || 'gemini-4',
    stepCount: stepTotal,
    userTurnCount: dialogueTurns.length,
    checkpoints,
    fullWriteWarnings,
    budgetTokens: CONTEXT_BUDGET_TOKENS,
    latestTokens,
    peakTokens,
    observedPeakTokens,
    initialBaseTokens,
    fillPct: Math.min(100, Math.round((latestTokens / CONTEXT_BUDGET_TOKENS) * 1000) / 10),
    peakFillPct: Math.min(100, Math.round((peakTokens / CONTEXT_BUDGET_TOKENS) * 1000) / 10),
    pureDialogueTokens,
    wasteTokens,
    purePct,
    wastePct,
    redactedSecretsCount: totalRedactedSecretsCount,
    sourceBytes: streamStats.totalBytes || logSize,
    corruptedLines: streamStats.corruptedLines,
    hasTrailingPartialLine: streamStats.hasTrailingPartialLine,
    unarchivableSymlinks,
    logSizeKb: Math.round(((streamStats.totalBytes || logSize) / 1024) * 10) / 10,
    buckets: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, Math.round(v)])),
    allWorkspaceFiles: liveWorkspaceFiles,
    liveWorkspaceFiles: effectiveTruthFiles,
    liveScratchFiles,
    hasCompiledRelay: existsSync(relayFilePath),
    relayFilePath,
    dialogueTurns
  };
}

function detectParentConversationId(cid, firstUserText = '') {
  const normCid = String(cid || '').trim().toLowerCase();
  try {
    const db = openHubDb();
    try {
      const mRow = db
        .prepare(`SELECT parent_cid FROM relay_manifests WHERE conversation_id = ?`)
        .get(normCid);
      if (mRow?.parent_cid && isValidCanonicalUuid(mRow.parent_cid)) {
        const cand = mRow.parent_cid.trim().toLowerCase();
        if (cand !== normCid) return cand;
      }

      const row = db.prepare(`SELECT value_json FROM hub_state WHERE key = ?`).get(`relay_parent:${normCid}`);
      if (row?.value_json) {
        const parsed = String(row.value_json).replace(/^"|"$/g, '').trim().toLowerCase();
        if (isValidCanonicalUuid(parsed) && parsed !== normCid) return parsed;
      }

      const sRow = db
        .prepare(`SELECT parent_session_id FROM sessions WHERE id = ?`)
        .get(`gemini:${normCid}`);
      if (sRow?.parent_session_id && sRow.parent_session_id.startsWith('gemini:')) {
        const cand = sRow.parent_session_id.slice(7).trim().toLowerCase();
        if (isValidCanonicalUuid(cand) && cand !== normCid) return cand;
      }
    } finally {
      db.close();
    }
  } catch {}

  const txt = String(firstUserText || '');
  const m =
    txt.match(/(?:relays|relay-artifacts)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.md|\/)/i) ||
    txt.match(/conversation:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i) ||
    txt.match(/(?:源窗口|接续|接力|继承|续接前序会话)[^\n]{0,100}?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  if (m && m[1] && m[1].toLowerCase() !== normCid) {
    return m[1].toLowerCase();
  }
  return '';
}

/**
 * Extracts ONLY an ancestor scroll's own `## 三` turns, split cleanly along turn boundaries (`### 第 N 轮`),
 * so multi-generation ancestor chains NEVER mid-turn slice or duplicate earlier generations (closes C07).
 */
function parseOwnTurnsFromRelayScroll(relayFilePath) {
  if (!existsSync(relayFilePath)) return { turnBlocks: [], parentHint: '' };
  try {
    const raw = readFileSync(relayFilePath, 'utf8');
    const parentMatch = raw.match(/-\s+\*\*续接前序会话\*\*：`([0-9a-f-]{36})`/i);
    const parentHint = parentMatch && isValidCanonicalUuid(parentMatch[1]) ? parentMatch[1].toLowerCase() : '';

    const sec3Idx = raw.indexOf('## 三、100% 用户原话');
    if (sec3Idx < 0) return { turnBlocks: [], parentHint };

    const afterHeadingNl = raw.indexOf('\n', sec3Idx);
    if (afterHeadingNl < 0) return { turnBlocks: [], parentHint };

    const body = raw.slice(afterHeadingNl + 1).trim();
    if (!body) return { turnBlocks: [], parentHint };

    const parts = body.split(/(?=^### 第 \d+ 轮)/m).map((s) => s.trim()).filter(Boolean);
    return { turnBlocks: parts, parentHint };
  } catch {
    return { turnBlocks: [], parentHint: '' };
  }
}

/**
 * Cycle-safe full ancestor chain resolver & `## 零` section builder (closes C07).
 * Uses `visited` + `activeCompileStack` to prevent `A <-> B` cycles and ensures every ancestor with live `brain/<anc>`
 * has its standalone immutable `data/relays/<anc>.md` compiled.
 */
function buildAncestorLineageAndZeroSection(cid, immediateParentCid, {
  callerAllowInner = false,
  enforceAuth = false,
  activeCompileStack = new Set()
} = {}) {
  if (!immediateParentCid || !isValidCanonicalUuid(immediateParentCid)) {
    return { parentCid: '', ancestorsChronological: [], zeroSectionLines: [] };
  }

  const brainRoot = getBrainRoot();
  const relaysDir = ensureRelaysDir();
  const lineageVisited = new Set([cid]);
  const ancestorsReverse = []; // immediate parent -> ... -> oldest root

  let curAnc = immediateParentCid.toLowerCase();
  while (curAnc && !lineageVisited.has(curAnc) && !activeCompileStack.has(curAnc) && lineageVisited.size < 512) {
    lineageVisited.add(curAnc);

    let ancRelayPath = '';
    try {
      ancRelayPath = resolveContainedPath(relaysDir, `${curAnc}.md`);
    } catch {
      break;
    }

    // Ensure ancestor scroll is compiled on disk if its brain/<curAnc> logs still exist
    if (!existsSync(ancRelayPath)) {
      try {
        const ancBrainDir = resolveContainedPath(brainRoot, curAnc);
        const ancLogsDir = resolveContainedPath(brainRoot, join(curAnc, '.system_generated', 'logs'));
        if (existsSync(ancBrainDir) && existsSync(ancLogsDir)) {
          compileLosslessRelay(curAnc, {
            callerAllowInner,
            enforceAuth,
            includeMarkdown: false,
            _visited: activeCompileStack
          });
        }
      } catch (err) {
        if (enforceAuth && (err?.statusCode === 404 || err?.statusCode === 403)) {
          throw err;
        }
      }
    }

    let manifestRow = null;
    try {
      const db = openHubDb();
      try {
        manifestRow = db
          .prepare(
            `SELECT relay_generation, parent_cid, turn_hashes_json, relay_path, relay_sha256
             FROM relay_manifests WHERE conversation_id = ?`
          )
          .get(curAnc);
      } finally {
        db.close();
      }
    } catch {}

    const scrollExists = existsSync(ancRelayPath);
    const relayBytes = scrollExists ? statSync(ancRelayPath).size : 0;
    const relaySha256 = scrollExists
      ? computeFileSha256Sync(ancRelayPath)
      : (manifestRow?.relay_sha256 || '');

    const { turnBlocks, parentHint } = scrollExists
      ? parseOwnTurnsFromRelayScroll(ancRelayPath)
      : { turnBlocks: [], parentHint: '' };

    let turnCount = turnBlocks.length;
    if (turnCount === 0 && manifestRow?.turn_hashes_json) {
      try {
        const arr = JSON.parse(manifestRow.turn_hashes_json);
        if (Array.isArray(arr)) turnCount = arr.length;
      } catch {}
    }

    ancestorsReverse.push({
      conversationId: curAnc,
      turnCount,
      relayBytes,
      relaySha256,
      relayPath: ancRelayPath,
      scrollExists,
      turnBlocks
    });

    const nextParent =
      (manifestRow?.parent_cid && isValidCanonicalUuid(manifestRow.parent_cid)
        ? manifestRow.parent_cid.toLowerCase()
        : '') ||
      detectParentConversationId(curAnc, parentHint ? `续接前序会话 ${parentHint}` : '');

    if (!nextParent || lineageVisited.has(nextParent) || activeCompileStack.has(nextParent)) {
      break;
    }
    curAnc = nextParent;
  }

  if (ancestorsReverse.length === 0) {
    // Immediate parent hit an active cycle (e.g. A <-> B where B is already on stack): break cycle cleanly!
    return { parentCid: '', ancestorsChronological: [], zeroSectionLines: [] };
  }

  const ancestorsChronological = ancestorsReverse.reverse().map((anc, idx) => ({
    ...anc,
    generation: idx + 1
  }));

  const zeroLines = [];
  zeroLines.push('## 零、前序接力会话链完整谱系与分卷索引');
  zeroLines.push('');
  zeroLines.push(
    `> 本会话承接前序共 **\`${ancestorsChronological.length}\`** 代无损接力链。每一代独立原话卷轴均已固化落盘于 \`data/relays/\`（即使旧会话 \`brain/<cid>\` 目录被删除亦 100% 永久可追溯）：`
  );
  zeroLines.push('');

  for (const anc of ancestorsChronological) {
    zeroLines.push(
      `- **Gen ${anc.generation}** · 会话 \`${anc.conversationId}\` · 轮数 \`${anc.turnCount}\` · 体积 \`${anc.relayBytes} bytes\` · SHA-256 \`${anc.relaySha256 || 'n/a'}\` · 独立卷轴：\`${anc.relayPath}\`${anc.scrollExists ? '' : ' *(独立卷轴缺失)*'}`
    );
  }
  zeroLines.push('');

  // Flatten all ancestor turns with generation tags to measure exact UTF-8 byte budget
  const taggedTurns = [];
  let totalDialogueBytes = 0;
  for (const anc of ancestorsChronological) {
    for (let tIdx = 0; tIdx < anc.turnBlocks.length; tIdx++) {
      // Shift `### 第 N 轮` heading inside `## 零` to `#### [Gen G · 第 N 轮]` so `## 三` parser stays pure
      const formattedBlock = anc.turnBlocks[tIdx].replace(
        /^###\s+第\s+(\d+)\s+轮/,
        `#### [前序 Gen ${anc.generation} (\`${anc.conversationId.slice(0, 8)}\`) · 第 $1 轮]`
      );
      const bLen = Buffer.byteLength(formattedBlock, 'utf8') + 2;
      taggedTurns.push({
        generation: anc.generation,
        conversationId: anc.conversationId,
        relayPath: anc.relayPath,
        turnNumber: tIdx + 1,
        text: formattedBlock,
        bytes: bLen
      });
      totalDialogueBytes += bLen;
    }
  }

  if (taggedTurns.length > 0) {
    if (totalDialogueBytes <= MAX_ANCESTOR_INLINE_BYTES) {
      zeroLines.push(
        `### 前序全链 100% 原话内联汇总（共 ${ancestorsChronological.length} 代 / ${taggedTurns.length} 轮，总计 ${totalDialogueBytes} bytes <= 64 KiB，零截断完整内联）`
      );
      zeroLines.push('');
      for (const tt of taggedTurns) {
        zeroLines.push(tt.text);
        zeroLines.push('');
      }
    } else {
      // Inline whole turns backwards from immediate parent (Gen K) up to <= 64 KiB (NEVER mid-turn UTF-16 slice!)
      const selectedReverse = [];
      let usedBytes = 0;
      for (let i = taggedTurns.length - 1; i >= 0; i--) {
        const cand = taggedTurns[i];
        if (selectedReverse.length > 0 && usedBytes + cand.bytes > MAX_ANCESTOR_INLINE_BYTES) {
          break;
        }
        selectedReverse.push(cand);
        usedBytes += cand.bytes;
        if (usedBytes >= MAX_ANCESTOR_INLINE_BYTES) break;
      }
      const selectedChrono = selectedReverse.reverse();
      const omittedCount = taggedTurns.length - selectedChrono.length;
      const omittedAncestors = ancestorsChronological.filter((a) =>
        taggedTurns.some(
          (t) =>
            t.conversationId === a.conversationId &&
            !selectedChrono.includes(t)
        )
      );

      zeroLines.push(
        `### 前序近期原话整轮无损内联（已按整轮边界完整内联最近 ${selectedChrono.length} 轮 / ${usedBytes} bytes；前序更早 ${omittedCount} 轮请按上方分卷索引直接 \`read_file\` 查阅独立卷轴）`
      );
      zeroLines.push('');
      if (omittedAncestors.length > 0) {
        zeroLines.push(
          `> **[分卷直读指引]** 前序全链对话合计 \`${totalDialogueBytes} bytes\`（超过单卷 64 KiB 内联上限）。为严守零截断原则（绝不从轮次中间截断字符），更早世代完整一字未删原话请直接用 \`read_file\` 读取对应独立卷轴：` +
            omittedAncestors.map((a) => `Gen ${a.generation}: \`${a.relayPath}\``).join(' ； ')
        );
        zeroLines.push('');
      }
      for (const tt of selectedChrono) {
        zeroLines.push(tt.text);
        zeroLines.push('');
      }
    }
  }

  const cleanAncestorsMeta = ancestorsChronological.map((a) => ({
    conversationId: a.conversationId,
    generation: a.generation,
    turnCount: a.turnCount,
    relayBytes: a.relayBytes,
    relaySha256: a.relaySha256,
    relayPath: a.relayPath
  }));

  return {
    parentCid: ancestorsChronological[ancestorsChronological.length - 1].conversationId,
    ancestorsChronological: cleanAncestorsMeta,
    zeroSectionLines: zeroLines
  };
}

/**
 * Archives `brain/<cid>/` deliverables (<= 25 MiB) into `data/relay-artifacts/<cid>/` preserving relative subpath,
 * verifying SHA-256 after copy (closes M06).
 */
function archiveBrainDeliverablesForRelay(cid, report) {
  const artifactsRoot = ensureArtifactsArchiveDir();
  const cidArtifactsDir = resolveContainedPath(artifactsRoot, cid);
  const brainRoot = getBrainRoot();
  const convDir = resolveContainedPath(brainRoot, cid);

  let allBrainArtifactsArchived = report.unarchivableSymlinks === 0;
  const archivedBrainEntries = [];

  for (const item of report.liveScratchFiles || []) {
    const relSubpath = item.relativePath || item.name;
    if (!relSubpath || relSubpath.startsWith('..')) {
      allBrainArtifactsArchived = false;
      continue;
    }

    if (item.bytes > MAX_BRAIN_ARTIFACT_BYTES) {
      allBrainArtifactsArchived = false;
      archivedBrainEntries.push({
        kind: 'brain_deliverable',
        path: item.path,
        originalPath: item.path,
        archivedPath: null,
        relativePath: relSubpath,
        name: item.name,
        bytes: item.bytes,
        edits: item.edits || 1,
        mtime: item.mtime,
        sha256: '',
        archived: false,
        reason: 'exceeds_25mib_limit'
      });
      continue;
    }

    try {
      if (!existsSync(cidArtifactsDir)) {
        mkdirSync(cidArtifactsDir, { recursive: true, mode: 0o700 });
      }
      const safeSrc = resolveContainedPath(convDir, relSubpath, { mustExist: true });
      const safeDest = resolveContainedPath(cidArtifactsDir, relSubpath);

      let copiedSha256 = '';
      let copiedBytes = item.bytes;
      const srcSha256 = computeFileSha256Sync(safeSrc);
      if (existsSync(safeDest)) {
        try {
          const dstSt = lstatSync(safeDest);
          if (dstSt.isFile() && dstSt.size === item.bytes && computeFileSha256Sync(safeDest) === srcSha256) {
            copiedSha256 = srcSha256;
          }
        } catch {}
      }
      if (!copiedSha256) {
        const res = copyFileAtomicVerifiedSync(safeSrc, safeDest);
        copiedSha256 = res.sha256;
        copiedBytes = res.bytes;
      }

      archivedBrainEntries.push({
        kind: 'brain_deliverable',
        path: safeDest,
        originalPath: safeSrc,
        archivedPath: safeDest,
        relativePath: relSubpath,
        name: item.name,
        bytes: copiedBytes,
        edits: item.edits || 1,
        mtime: item.mtime,
        sha256: copiedSha256,
        archived: true
      });
    } catch {
      allBrainArtifactsArchived = false;
      archivedBrainEntries.push({
        kind: 'brain_deliverable',
        path: item.path,
        originalPath: item.path,
        archivedPath: null,
        relativePath: relSubpath,
        name: item.name,
        bytes: item.bytes,
        edits: item.edits || 1,
        mtime: item.mtime,
        sha256: '',
        archived: false,
        reason: 'copy_or_verify_failed'
      });
    }
  }

  return { allBrainArtifactsArchived, archivedBrainEntries, cidArtifactsDir };
}

function sumDirectoryBytesSync(dirPath) {
  if (!existsSync(dirPath)) return 0;
  let total = 0;
  const walk = (d) => {
    let entries = [];
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.name.includes('.tmp.')) continue;
      const full = join(d, ent.name);
      try {
        const lst = lstatSync(full);
        if (lst.isSymbolicLink()) continue;
        if (lst.isDirectory()) walk(full);
        else if (lst.isFile()) total += lst.size;
      } catch {}
    }
  };
  walk(dirPath);
  return total;
}

function sliceUtf8Bounded(str, maxBytes) {
  const buf = Buffer.from(String(str || ''), 'utf8');
  if (buf.length <= maxBytes) {
    return { slice: String(str || ''), truncated: false };
  }
  const dec = new StringDecoder('utf8');
  const slice = dec.write(buf.subarray(0, maxBytes));
  // Notice we intentionally do NOT append dec.end() here so a trailing partial multi-byte sequence is omitted cleanly without U+FFFD!
  return { slice, truncated: true };
}

function parseWorkspaceCwdSimple(workspaceUris = '') {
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

/**
 * Deterministically compiles the Lossless Verbatim Relay Scroll (`data/relays/<cid>.md`):
 * 0 LLM fuzzy summarization, 100% verbatim user prompts + final turn conclusions + live disk truth index,
 * cycle-safe ancestor continuation chain (`A -> B -> C`), atomic `.tmp` + `fsync` + `.prev` publish,
 * and `relay_manifests` SHA-256 verification (closes C03, C06, C07, C11, M06, N05).
 */
export function compileLosslessRelay(conversationId, optsOrDepth = {}) {
  const cid = assertCanonicalUuid(conversationId);
  const opts =
    typeof optsOrDepth === 'number'
      ? { _chainDepth: optsOrDepth }
      : optsOrDepth && typeof optsOrDepth === 'object'
        ? optsOrDepth
        : {};

  const {
    callerAllowInner = false,
    enforceAuth = false,
    includeMarkdown = false,
    maxMarkdownBytes = 65536,
    _visited = null
  } = opts;

  const brainRoot = getBrainRoot();
  const relaysDir = ensureRelaysDir();
  const artifactsRoot = ensureArtifactsArchiveDir();

  if (enforceAuth && !callerAllowInner) {
    const dbAuth = openHubDb();
    try {
      if (isConversationOrAncestorPrivate(dbAuth, cid, { brainRoot, relaysDir })) {
        throw createNotFoundOrLockedError();
      }
    } finally {
      dbAuth.close();
    }
  }

  const summaries = loadConversationSummariesMap(60);
  const report = inspectConversation(cid, summaries.get(cid) || null);

  // Offline fallback when brain/<cid> has already been deleted by the user
  if (!report) {
    const archivedPath = resolveContainedPath(relaysDir, `${cid}.md`);
    if (existsSync(archivedPath)) {
      const markdown = readFileSync(archivedPath, 'utf8');
      const relayBytes = Buffer.byteLength(markdown, 'utf8');
      const relaySha256 = computeFileSha256Sync(archivedPath);

      let manifestRow = null;
      try {
        const db = openHubDb();
        try {
          manifestRow = db.prepare(`SELECT * FROM relay_manifests WHERE conversation_id = ?`).get(cid);
        } finally {
          db.close();
        }
      } catch {}

      const titleMatch = markdown.match(/^#\s+III\s*·\s*MUSE\s*无损原话接力卷轴\s*—\s*(.+)$/m);
      const reductionMatch = markdown.match(/(?:实测上下文缩减率|已物理剥离)\s+\*\*`([\d.]+)%`\*\*/);
      const peakUnknown = markdown.includes('源日志未记录 token 计数器') || markdown.includes('源峰值未知');
      const title =
        (titleMatch ? titleMatch[1].trim() : summaries.get(cid)?.title) || `会话 ${cid.slice(0, 8)}`;

      const estimatedContextReductionPct =
        !peakUnknown && reductionMatch ? Number(reductionMatch[1]) : null;

      let verbatimTurnCount = 0;
      let redactedSecretsCount = 0;
      if (manifestRow?.turn_hashes_json) {
        try {
          const th = JSON.parse(manifestRow.turn_hashes_json);
          if (Array.isArray(th)) {
            verbatimTurnCount = th.length;
            redactedSecretsCount = th.reduce((acc, x) => acc + (Number(x.redactionsCount) || 0), 0);
          }
        } catch {}
      }
      if (verbatimTurnCount === 0) {
        verbatimTurnCount = (markdown.match(/^### 第 \d+ 轮/gm) || []).length;
      }

      const cidArtifactsDir = resolveContainedPath(artifactsRoot, cid);
      const archiveBytes = relayBytes + sumDirectoryBytesSync(cidArtifactsDir);

      const isResearchSession = isResearchSessionForRelay({
        conversationId: cid,
        title,
        workspaceUris: summaries.get(cid)?.workspaceUris || '',
        sampleText: markdown.slice(0, 4000)
      });
      const continuationPrompt = buildRelayContinuationPrompt({
        title,
        conversationId: cid,
        relayFilePath: archivedPath,
        isResearch: isResearchSession
      });

      const res = {
        conversationId: cid,
        shortId: cid.slice(0, 8),
        title,
        isResearchSession,
        hasCompiledRelay: true,
        verifiedComplete: manifestRow ? Boolean(manifestRow.verified_complete) : true,
        corruptedLines: 0,
        allBrainArtifactsArchived: true,
        relayGeneration: manifestRow ? Number(manifestRow.relay_generation) || 0 : 0,
        parentConversationId: manifestRow?.parent_cid || '',
        relayFilePath: archivedPath,
        relaySha256,
        relayBytes,
        archiveBytes,
        relaySizeKb: Math.round((relayBytes / 1024) * 10) / 10,
        relayTokens: estimateTokensFromChars(markdown),
        verbatimTurnCount,
        verbatimTurnMatchPct: 100,
        redactedSecretsCount,
        estimatedContextReductionPct,
        wastePct: estimatedContextReductionPct,
        continuationPrompt
      };
      if (includeMarkdown) {
        const bounded = sliceUtf8Bounded(markdown, maxMarkdownBytes);
        res.markdownSlice = bounded.slice;
        res.markdownTruncated = bounded.truncated;
      }
      return res;
    }
    throw new Error(`找不到会话日志: ${cid}`);
  }

  const activeCompileStack = _visited instanceof Set ? new Set(_visited) : new Set();
  activeCompileStack.add(cid);

  const detectedParentCid = detectParentConversationId(
    cid,
    report.dialogueTurns[0]?.userVerbatim || ''
  );

  if (enforceAuth && !callerAllowInner && detectedParentCid) {
    const dbAncAuth = openHubDb();
    try {
      if (isConversationOrAncestorPrivate(dbAncAuth, detectedParentCid, { brainRoot, relaysDir })) {
        throw createNotFoundOrLockedError();
      }
    } finally {
      dbAncAuth.close();
    }
  }

  const {
    parentCid,
    ancestorsChronological,
    zeroSectionLines
  } = buildAncestorLineageAndZeroSection(cid, detectedParentCid, {
    callerAllowInner,
    enforceAuth,
    activeCompileStack
  });

  // Archive brain/<cid>/ deliverables (M06)
  let {
    allBrainArtifactsArchived,
    archivedBrainEntries,
    cidArtifactsDir
  } = archiveBrainDeliverablesForRelay(cid, report);

  // Materialize > 32 KiB final assistant reply sidecars atomically (C06, C11)
  const assistantSidecars = [];
  const turnHashes = [];
  const turnRenderEntries = report.dialogueTurns.map((turn, idx) => {
    const turnNumber = idx + 1;
    let sidecarPath = null;
    let inlineAssistantMarkdown = turn.assistantFinalReply;

    if (turn.assistantBytes > MAX_ASSISTANT_INLINE_BYTES) {
      try {
        if (!existsSync(cidArtifactsDir)) {
          mkdirSync(cidArtifactsDir, { recursive: true, mode: 0o700 });
        }
        const targetSidecar = resolveContainedPath(cidArtifactsDir, `turn-${turnNumber}-assistant.md`);
        const buf = Buffer.from(turn.assistantFinalReply, 'utf8');
        const writtenSha = writeBufferAtomicVerifiedSync(targetSidecar, buf, { backupPrev: false });
        sidecarPath = targetSidecar;
        assistantSidecars.push({
          kind: 'assistant_turn_sidecar',
          turnIndex: turnNumber,
          path: targetSidecar,
          bytes: turn.assistantBytes,
          sha256: writtenSha,
          archived: true
        });
        const preview20 = buildPreviewWithClosedFences(turn.assistantFinalReply, 20);
        inlineAssistantMarkdown = [
          preview20,
          '',
          `> **[MUSE 超长终版回复无损分卷指针]** 本轮 AI 终版回复完整体积 \`${turn.assistantBytes} bytes\`（SHA-256: \`${writtenSha}\`），0 字节删减完整原稿已独立封存至：\`${targetSidecar}\`（如需查阅完整细节请直接调用 \`read_file\` 读取该文件）。`
        ].join('\n');
      } catch {
        // Fallback to keeping full reply inline so 0 bytes are ever lost
        sidecarPath = null;
        inlineAssistantMarkdown = turn.assistantFinalReply;
      }
    }

    turnHashes.push({
      turnIndex: turnNumber,
      stepIndex: turn.stepIndex,
      status: turn.status,
      userBytes: turn.userBytes,
      userSha256: turn.userSha256,
      assistantBytes: turn.assistantBytes,
      assistantSha256: turn.assistantSha256,
      sidecarPath,
      redactionsCount: turn.redactionsCount
    });

    return {
      turn,
      turnNumber,
      sidecarPath,
      inlineAssistantMarkdown
    };
  });

  // Build complete untruncated artifacts list for relay_manifests.artifacts_json (closes M06)
  const workspaceArtifactEntries = (report.allWorkspaceFiles || []).map((f) => ({
    kind: 'workspace',
    path: f.path,
    name: f.name,
    bytes: f.bytes,
    edits: f.edits,
    mtime: f.mtime,
    archived: true
  }));

  const completeArtifactsManifest = [
    ...workspaceArtifactEntries,
    ...archivedBrainEntries,
    ...assistantSidecars
  ];

  // Display list for Markdown Section II (workspace truth files + archived brain deliverables)
  const displayTruthFiles = [
    ...workspaceArtifactEntries,
    ...archivedBrainEntries
  ];

  let truthManifestFilePath = '';
  if (displayTruthFiles.length > 60) {
    try {
      if (!existsSync(cidArtifactsDir)) {
        mkdirSync(cidArtifactsDir, { recursive: true, mode: 0o700 });
      }
      const manifestTarget = resolveContainedPath(cidArtifactsDir, 'truth-files-manifest.json');
      writeBufferAtomicVerifiedSync(
        manifestTarget,
        Buffer.from(JSON.stringify(completeArtifactsManifest, null, 2), 'utf8'),
        { backupPrev: false }
      );
      truthManifestFilePath = manifestTarget;
    } catch {
      allBrainArtifactsArchived = false;
    }
  }

  // Compute persistent relay_generation (N03, C07)
  const titleParsed = stripRelayTitleDecorations(report.title);
  const relayGeneration =
    ancestorsChronological.length > 0
      ? ancestorsChronological.length
      : titleParsed.relayCount;

  // Preliminary dialogue token estimate to compute honest reduction before final Buffer length
  const prelimReductionPct =
    report.observedPeakTokens > 0
      ? Math.min(
          99.9,
          Math.max(
            0,
            Math.round(((report.observedPeakTokens - report.pureDialogueTokens) / report.observedPeakTokens) * 1000) / 10
          )
        )
      : null;

  const lines = [];
  lines.push(`# III · MUSE 无损原话接力卷轴 — ${report.title}`);
  lines.push('');
  lines.push(`- **源会话 ID**：\`${report.conversationId}\``);
  lines.push(`- **接力世代**：\`Gen ${relayGeneration + 1}\`（已续接 \`${relayGeneration}\` 次）`);
  if (parentCid) {
    lines.push(`- **续接前序会话**：\`${parentCid}\`（前序全链谱系已收录于第零节）`);
  }
  lines.push(`- **提纯时间**：\`${new Date().toISOString()}\``);
  if (report.observedPeakTokens > 0) {
    lines.push(
      `- **原窗口峰值负载**：\`${report.observedPeakTokens.toLocaleString('en-US')} / ${report.budgetTokens.toLocaleString('en-US')} tokens (${report.peakFillPct}%)\``
    );
    lines.push(
      `- **去废料后净体积**：\`~${report.pureDialogueTokens.toLocaleString('en-US')} tokens\`（实测上下文缩减率 **\`${prelimReductionPct}%\`**，已剥离中间废代码草稿、终端刷屏与作废预览图，**100% 保留用户全部原话**）`
    );
  } else {
    lines.push(`- **原窗口峰值负载**：\`未知（源日志未记录 token 计数器）\``);
    lines.push(
      `- **去废料后净体积**：\`~${report.pureDialogueTokens.toLocaleString('en-US')} tokens\`（源峰值未知，不虚构缩减百分比；**100% 保留用户全部原话**）`
    );
  }
  lines.push(
    `- **完整性校验状态**：\`${report.corruptedLines === 0 && allBrainArtifactsArchived ? 'VERIFIED_COMPLETE' : 'PARTIAL_UNVERIFIED'}\`（源损坏行 \`${report.corruptedLines}\`，敏感凭据脱敏 \`${report.redactedSecretsCount}\` 处）`
  );
  lines.push('');
  lines.push('> [!IMPORTANT] **新窗口防幻觉铁律**');
  lines.push('> 1. 下方第三节收录了用户在源窗口发出的**每一句完整原话（100% 零裁剪，含首尾空白、缩进与空输入标记）**及每轮最终定稿回复，所有细节要求、审美否决与边界约束均以此为准。');
  lines.push('> 2. 代码实现与视觉资产**一律以下方第二节列出的磁盘现存终版文件与 `data/relay-artifacts/` 归档为唯一真值**；切勿再去读取源会话的原始 `transcript*.jsonl`。');
  lines.push('> 3. 继续开发时请严格遵守「切断式开发纪律」：修改既有文件用 `edit_file` 局部替换；批量读旧代码、排错与多图筛选派发 `invoke_subagent` 隔离执行。');
  lines.push('');

  if (zeroSectionLines.length > 0) {
    for (const zl of zeroSectionLines) lines.push(zl);
  }

  lines.push('## 一、施工废料剥离账本（源窗口上下文解剖）');
  lines.push('');
  lines.push(
    `- 纯净有效对话（保留）：\`~${report.pureDialogueTokens.toLocaleString('en-US')} tokens${report.purePct !== null ? ` (${report.purePct}%)` : ''}\``
  );
  lines.push(`- 代码写入与整篇重抄草稿（已剥离，真值已在磁盘）：\`~${report.buckets.codeWrite.toLocaleString('en-US')} tokens\``);
  lines.push(`- 终端日志与排错输出（已剥离）：\`~${report.buckets.terminalShell.toLocaleString('en-US')} tokens\``);
  lines.push(`- 源码与文档中间读取（已剥离）：\`~${report.buckets.fileRead.toLocaleString('en-US')} tokens\``);
  lines.push(`- 多模态审图与废预览图（已剥离）：\`~${report.buckets.mediaInspect.toLocaleString('en-US')} tokens\``);
  if (report.buckets.transcriptDump > 0) {
    lines.push(`- 旧会话原始日志套娃读取（已剥离）：\`~${report.buckets.transcriptDump.toLocaleString('en-US')} tokens\``);
  }
  lines.push('');

  lines.push('## 二、磁盘现存终版真值文件索引（Disk Truth Index）');
  lines.push('');
  if (displayTruthFiles.length === 0) {
    lines.push('- *(源会话未直接修改持久化项目文件，或仅在讨论/诊断阶段)*');
  } else {
    for (const f of displayTruthFiles.slice(0, 60)) {
      const kb = (f.bytes / 1024).toFixed(1);
      if (f.kind === 'brain_deliverable') {
        const statusNote = f.archived
          ? `已独立归档自 \`brain/${cid}/${f.relativePath}\`，SHA-256: \`${f.sha256.slice(0, 16)}\``
          : `未归档 (${f.reason || 'unknown'})`;
        lines.push(`- \`${f.path}\` (\`${kb} KB\`, ${statusNote})`);
      } else {
        lines.push(`- \`${f.path}\` (\`${kb} KB\`, 修改 \`${f.edits}\` 次)`);
      }
    }
    if (displayTruthFiles.length > 60) {
      lines.push(
        `- **完整真值清单（共 \`${displayTruthFiles.length}\` 项，正文展示前 60 项）**：完整未截断 JSON 索引已落盘至 \`${truthManifestFilePath}\``
      );
    }
  }
  lines.push('');

  lines.push(`## 三、100% 用户原话与每轮终版结论时间轴（共 ${report.userTurnCount} 轮）`);
  lines.push('');

  let matchedTurns = 0;
  for (const entry of turnRenderEntries) {
    const { turn, turnNumber, inlineAssistantMarkdown } = entry;
    const statusBadge = turn.status === 'in_progress' ? ' [未完结进行中轮次]' : '';
    lines.push(`### 第 ${turnNumber} 轮${statusBadge}`);
    lines.push(
      `**【用户原话（100% 完整保留 · bytes=${turn.userBytes} · sha256=${turn.userSha256}）】**`
    );

    if (turn.userBytes === 0) {
      lines.push(
        `<!-- MUSE_VERBATIM_USER turn=${turnNumber} bytes=0 sha256=${turn.userSha256} empty=true -->`
      );
      lines.push('<!-- /MUSE_VERBATIM_USER -->');
    } else {
      lines.push(
        `<!-- MUSE_VERBATIM_USER turn=${turnNumber} bytes=${turn.userBytes} sha256=${turn.userSha256} -->`
      );
      lines.push(turn.userVerbatim);
      lines.push('<!-- /MUSE_VERBATIM_USER -->');
    }
    lines.push('');

    if (sha256Hex(turn.userVerbatim) === turn.userSha256) {
      matchedTurns += 1;
    }

    if (inlineAssistantMarkdown) {
      lines.push(
        `**【AI 终版回复】** *(本轮后台执行工具 ${turn.toolsUsedCount} 次${turn.status === 'in_progress' ? ' · 当前轮次尚未完结' : '，中间废料已剥离'})*`
      );
      lines.push(inlineAssistantMarkdown);
      lines.push('');
    } else if (turn.status === 'in_progress') {
      lines.push(
        `**【AI 状态】** *([未完结进行中轮次] 本轮已执行工具 ${turn.toolsUsedCount} 次，尚未产出最终定稿回复)*`
      );
      lines.push('');
    }
  }

  const markdown = lines.join('\n');
  const markdownBuf = Buffer.from(markdown, 'utf8');
  const relaySha256 = writeBufferAtomicVerifiedSync(report.relayFilePath, markdownBuf, {
    backupPrev: true
  });
  const relayBytes = markdownBuf.length;
  const relayTokens = estimateTokensFromChars(markdown);

  const estimatedContextReductionPct =
    report.observedPeakTokens > 0
      ? Math.min(
          99.9,
          Math.max(
            0,
            Math.round(((report.observedPeakTokens - relayTokens) / report.observedPeakTokens) * 1000) / 10
          )
        )
      : null;

  const verifiedComplete = report.corruptedLines === 0 && allBrainArtifactsArchived;
  const archiveBytes = relayBytes + sumDirectoryBytesSync(cidArtifactsDir);
  const verbatimTurnCount = report.dialogueTurns.length;
  const verbatimTurnMatchPct =
    verbatimTurnCount === 0 ? 100 : Math.round((matchedTurns / verbatimTurnCount) * 1000) / 10;

  // Determine vault_tag & monotonic privacy_lock and upsert relay_manifests (C03, C07)
  const workspaceCwd = parseWorkspaceCwdSimple(report.workspaceUris || '');
  const sampleForVault = report.dialogueTurns
    .slice(0, 12)
    .map((t) => t.userVerbatim)
    .join('\n')
    .slice(0, 6000);

  const dbManifest = openHubDb();
  try {
    const sessRow = dbManifest
      .prepare(`SELECT vault_tag, privacy_lock FROM sessions WHERE id = ?`)
      .get(`gemini:${cid}`);
    let noteRow = null;
    try {
      noteRow = dbManifest
        .prepare(`SELECT wing_override FROM capsule_notes WHERE item_key = ?`)
        .get(`sess:gemini:${cid}`);
    } catch {}
    const prevManifest = dbManifest
      .prepare(`SELECT vault_tag, privacy_lock FROM relay_manifests WHERE conversation_id = ?`)
      .get(cid);

    let vaultTag =
      sessRow?.vault_tag ||
      prevManifest?.vault_tag ||
      classifyVaultByContentAndPath(sampleForVault, workspaceCwd, report.title);

    const ancestorPrivate = parentCid
      ? isConversationOrAncestorPrivate(dbManifest, parentCid, { brainRoot, relaysDir })
      : false;

    const isSanctuary =
      vaultTag === 'personal_inner' ||
      prevManifest?.vault_tag === 'personal_inner' ||
      Number(sessRow?.privacy_lock) === 1 ||
      Number(prevManifest?.privacy_lock) === 1 ||
      String(noteRow?.wing_override || '').toLowerCase() === 'sanctuary' ||
      ancestorPrivate;

    if (
      prevManifest?.vault_tag === 'personal_inner' ||
      sessRow?.vault_tag === 'personal_inner' ||
      String(noteRow?.wing_override || '').toLowerCase() === 'sanctuary'
    ) {
      vaultTag = 'personal_inner';
    }
    const privacyLock = isSanctuary ? 1 : 0;

    const nowIso = new Date().toISOString();
    dbManifest.prepare(`
      INSERT INTO relay_manifests (
        conversation_id, vault_tag, privacy_lock, relay_generation, parent_cid,
        ancestors_json, turn_hashes_json, artifacts_json, relay_path, relay_sha256,
        source_bytes, verified_complete, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        vault_tag = CASE WHEN relay_manifests.vault_tag = 'personal_inner' THEN 'personal_inner' ELSE excluded.vault_tag END,
        privacy_lock = MAX(relay_manifests.privacy_lock, excluded.privacy_lock),
        relay_generation = excluded.relay_generation,
        parent_cid = CASE WHEN excluded.parent_cid != '' THEN excluded.parent_cid ELSE relay_manifests.parent_cid END,
        ancestors_json = excluded.ancestors_json,
        turn_hashes_json = excluded.turn_hashes_json,
        artifacts_json = excluded.artifacts_json,
        relay_path = excluded.relay_path,
        relay_sha256 = excluded.relay_sha256,
        source_bytes = excluded.source_bytes,
        verified_complete = excluded.verified_complete,
        updated_at = excluded.updated_at
    `).run(
      cid,
      vaultTag,
      privacyLock,
      relayGeneration,
      parentCid || '',
      JSON.stringify(ancestorsChronological),
      JSON.stringify(turnHashes),
      JSON.stringify(completeArtifactsManifest),
      report.relayFilePath,
      relaySha256,
      report.sourceBytes,
      verifiedComplete ? 1 : 0,
      nowIso
    );

    if (enforceAuth && !callerAllowInner && isSanctuary) {
      throw createNotFoundOrLockedError();
    }
  } finally {
    dbManifest.close();
  }

  const isResearchSession = isResearchSessionForRelay({
    conversationId: report.conversationId,
    title: report.title,
    workspaceUris: report.workspaceUris || '',
    filePaths: (report.allWorkspaceFiles || []).map((f) => f.path),
    sampleText: sampleForVault
  });

  const continuationPrompt = buildRelayContinuationPrompt({
    title: report.title,
    conversationId: report.conversationId,
    relayFilePath: report.relayFilePath,
    isResearch: isResearchSession
  });

  const { dialogueTurns: _omitTurns, allWorkspaceFiles: _omitAllWs, ...compactReport } = report;
  const result = {
    ...compactReport,
    isResearchSession,
    hasCompiledRelay: true,
    verifiedComplete,
    allBrainArtifactsArchived,
    relayGeneration,
    parentConversationId: parentCid || '',
    ancestors: ancestorsChronological,
    relaySha256,
    relayBytes,
    archiveBytes,
    relaySizeKb: Math.round((relayBytes / 1024) * 10) / 10,
    relayTokens,
    verbatimTurnCount,
    verbatimTurnMatchPct,
    redactedSecretsCount: report.redactedSecretsCount,
    estimatedContextReductionPct,
    continuationPrompt
  };

  if (includeMarkdown) {
    const bounded = sliceUtf8Bounded(markdown, maxMarkdownBytes);
    result.markdownSlice = bounded.slice;
    result.markdownTruncated = bounded.truncated;
  }

  return result;
}

/**
 * Lists all candidate local Antigravity Language Server endpoints (`httpPort` + `csrfToken`),
 * strictly prioritizing live PID-verified `~/.gemini/antigravity/daemon/hub_*.json` entries
 * BEFORE `process.env.ANTIGRAVITY_LS_ADDRESS` (which can hold a stale port in Hook runners after an LS restart).
 */
export function discoverAntigravityLanguageServerCandidates() {
  const out = [];
  const seen = new Set();
  const pushCandidate = (hostPort, csrfToken, source) => {
    const cleanAddr = String(hostPort || '')
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/\/.*$/, '')
      .replace(/^localhost:/i, '127.0.0.1:');
    const tok = String(csrfToken || '').trim();
    if (!cleanAddr || !tok) return;
    const baseUrl = `http://${cleanAddr}/product.v1.ConversationService`;
    const key = `${baseUrl}|${tok}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ baseUrl, csrfToken: tok, source });
  };

  const daemonDir = process.env.MUSE_DAEMON_DIR || join(HOME, '.gemini', 'antigravity', 'daemon');
  if (existsSync(daemonDir)) {
    const liveDaemons = [];
    for (const fname of readdirSync(daemonDir)) {
      if (!/^hub_\d+\.json$/.test(fname)) continue;
      const full = join(daemonDir, fname);
      try {
        const st = statSync(full);
        const info = JSON.parse(readFileSync(full, 'utf8'));
        if (info?.pid && info?.httpPort && info?.csrfToken) {
          process.kill(Number(info.pid), 0); // throws if PID is dead
          liveDaemons.push({ ...info, mtimeMs: st.mtimeMs });
        }
      } catch {
        // dead daemon file
      }
    }
    liveDaemons.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const d of liveDaemons) {
      pushCandidate(`127.0.0.1:${d.httpPort}`, d.csrfToken, `daemon:${d.pid}`);
    }
  }

  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    pushCandidate(process.env.ANTIGRAVITY_LS_ADDRESS, process.env.ANTIGRAVITY_CSRF_TOKEN, 'env');
  }

  return out;
}

export function discoverAntigravityLanguageServer() {
  const list = discoverAntigravityLanguageServerCandidates();
  return list[0] || null;
}

async function callConversationService(ls, method, bodyObj, timeoutMs = 4500) {
  const candidates = discoverAntigravityLanguageServerCandidates();
  const ordered = ls
    ? [ls, ...candidates.filter((c) => c.baseUrl !== ls.baseUrl || c.csrfToken !== ls.csrfToken)]
    : candidates;
  if (!ordered.length) {
    throw new Error('未检测到运行中的 Antigravity Language Server');
  }

  let lastErr = null;
  for (const target of ordered) {
    try {
      const resp = await fetch(`${target.baseUrl}/${method}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': target.csrfToken
        },
        body: JSON.stringify(bodyObj),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!resp.ok) {
        const errTxt = await resp.text().catch(() => '');
        const httpErr = new Error(`ConversationService/${method} HTTP ${resp.status}: ${errTxt.slice(0, 160)}`);
        httpErr.statusCode = resp.status;
        httpErr.responseBody = errTxt.slice(0, 500);
        if (resp.status === 401 || resp.status === 403) {
          lastErr = httpErr;
          continue;
        }
        throw httpErr;
      }
      return await resp.json();
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`ConversationService/${method} 调用失败`);
}

const ROMAN_UNICODE_MAP = {
  'Ⅰ': 1, 'Ⅱ': 2, 'Ⅲ': 3, 'Ⅳ': 4, 'Ⅴ': 5, 'Ⅵ': 6,
  'Ⅶ': 7, 'Ⅷ': 8, 'Ⅸ': 9, 'Ⅹ': 10, 'Ⅺ': 11, 'Ⅻ': 12
};

export function toRoman(num) {
  const n = Math.max(1, Math.min(3999, Math.floor(Number(num) || 1)));
  const table = [
    [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'],
    [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'],
    [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']
  ];
  let rem = n;
  let out = '';
  for (const [val, sym] of table) {
    while (rem >= val) {
      out += sym;
      rem -= val;
    }
  }
  return out;
}

export function parseRoman(token = '') {
  const s = String(token || '').trim();
  if (!s) return 0;
  if (ROMAN_UNICODE_MAP[s]) return ROMAN_UNICODE_MAP[s];
  if (!/^[IVXLCDM]+$/.test(s)) return 0;
  const vals = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  let total = 0;
  for (let i = 0; i < s.length; i++) {
    const curr = vals[s[i]];
    const next = i + 1 < s.length ? vals[s[i + 1]] : 0;
    if (curr < next) total -= curr;
    else total += curr;
  }
  return total >= 1 && total <= 3999 && toRoman(total) === s ? total : 0;
}

export function stripRelayTitleDecorations(rawTitle = '') {
  let s = String(rawTitle || '').replace(/^\[已接力可删\]\s*/g, '').trim();
  let relayCount = 0;
  const m = s.match(/^(.*?)\s*·\s*(?:续(?:\s*(\d+))?|([IVXLCDM]+|[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩⅪⅫ]))$/);
  if (m) {
    const candidateBase = m[1].trim();
    if (m[3]) {
      const parsed = parseRoman(m[3]);
      if (parsed >= 1 && parsed <= 3999 && candidateBase) {
        s = candidateBase;
        relayCount = parsed;
      }
    } else if (candidateBase) {
      s = candidateBase;
      relayCount = m[2] ? Math.max(1, Number(m[2])) : 1;
    }
  }
  return { baseTitle: s || '未命名会话', relayCount };
}

export function buildSuccessorTitle(rawTitle = '', knownParentGen = null) {
  const { baseTitle, relayCount } = stripRelayTitleDecorations(rawTitle);
  const hasKnownGen =
    typeof knownParentGen === 'number' &&
    Number.isFinite(knownParentGen) &&
    knownParentGen >= 0;
  const nextCount = hasKnownGen ? Math.floor(knownParentGen) + 1 : relayCount + 1;
  const cleanBase = baseTitle.slice(0, 56).trim();
  return `${cleanBase} · ${toRoman(nextCount)}`;
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Atomically enqueues a pending relay job in SQLite `relay_jobs` (`ON CONFLICT(source_cid) DO NOTHING`, closes M03).
 */
export function enqueueRelayJob(conversationId, { fillPct = 90 } = {}) {
  const cid = assertCanonicalUuid(conversationId);
  const db = openHubDb();
  const nowIso = new Date().toISOString();
  try {
    db.prepare(`
      INSERT INTO relay_jobs (source_cid, status, fill_pct, updated_at)
      VALUES (?, 'pending', ?, ?)
      ON CONFLICT(source_cid) DO NOTHING
    `).run(cid, Number(fillPct) || 90, nowIso);

    const row = db
      .prepare(`SELECT source_cid, status, child_cid, child_title, fill_pct, relay_path FROM relay_jobs WHERE source_cid = ?`)
      .get(cid);
    return {
      ok: true,
      sourceConversationId: cid,
      status: row?.status || 'pending',
      childConversationId: row?.child_cid || '',
      childTitle: row?.child_title || ''
    };
  } finally {
    db.close();
  }
}

function refreshRelayJobLease(cid, leaseOwner, leaseMs = 45_000) {
  const db = openHubDb();
  try {
    const nowMs = Date.now();
    const res = db.prepare(`
      UPDATE relay_jobs
      SET lease_expires_ms = ?, updated_at = ?
      WHERE source_cid = ? AND status = 'leased' AND lease_owner = ?
    `).run(nowMs + leaseMs, new Date(nowMs).toISOString(), cid, leaseOwner);
    return res.changes > 0;
  } finally {
    db.close();
  }
}

function isModelIncompatibilityError(err) {
  const status = Number(err?.statusCode) || 0;
  if (status !== 400 && status !== 404) return false;
  const blob = `${err?.message || ''} ${err?.responseBody || ''}`;
  return /model|unsupported|invalid.*model|unknown.*model|not\s*found.*model/i.test(blob);
}

async function findExistingRemoteRelayChild(ls, cid) {
  const targetTag = `from:${cid}`;
  try {
    const resp = await callConversationService(ls, 'ListConversations', {
      tags: [targetTag]
    });
    const list = Array.isArray(resp?.conversations)
      ? resp.conversations
      : Array.isArray(resp?.items)
        ? resp.items
        : [];
    for (const item of list) {
      const conv = item?.conversation || item;
      const id = String(conv?.id || conv?.conversationId || '').trim().toLowerCase();
      const tags = Array.isArray(conv?.metadata?.tags)
        ? conv.metadata.tags
        : Array.isArray(conv?.tags)
          ? conv.tags
          : [];
      if (isValidCanonicalUuid(id) && id !== cid && tags.includes(targetTag)) {
        return {
          childId: id,
          childTitle: String(conv?.annotations?.title || conv?.title || '').trim()
        };
      }
    }
  } catch {
    // ListConversations unsupported or temporarily unreachable
  }
  return null;
}

async function executeRelaySpawnFlow(
  cid,
  {
    forceManual = false,
    dryRunNoPrompt = false,
    callerAllowInner = false,
    enforceAuth = false,
    leaseOwner = '',
    attemptNumber = 1
  } = {}
) {
  const heartbeat = () => {
    if (!leaseOwner) return true;
    if (!refreshRelayJobLease(cid, leaseOwner)) {
      throw new Error('接力任务租约已失效或被新工作进程接管');
    }
    return true;
  };

  heartbeat();
  const ls = discoverAntigravityLanguageServer();
  if (!ls) {
    throw new Error('未检测到运行中的 Antigravity Language Server');
  }

  const srcConv = await callConversationService(ls, 'GetConversation', { conversationId: cid });
  const parentId = String(srcConv?.metadata?.parentConversationId || '').trim();
  if (!forceManual && parentId) {
    return { ok: false, skipped: true, reason: 'subagent_conversation' };
  }

  // Gate 0: True Quiescent Idle Precondition — wait for in-flight non-daemon background tasks,
  // running subagents, and queued high-priority wakeup messages before sealing & spawning!
  // Emergency fallback is only permitted at `>= 99%` extreme ceiling, where old window deletion is withheld.
  const wmPre = fastReadLatestTokenWatermark(cid);
  let emergencyBlockingReasons = [];
  if (!forceManual && !dryRunNoPrompt) {
    const srcRunState = String(srcConv?.state?.runState || '');
    if (srcRunState === 'RUN_STATE_RUNNING') {
      return {
        ok: false,
        deferred: true,
        reason: 'conversation_running',
        blockingReasons: ['parent_running']
      };
    }
    const quiescence = await inspectConversationQuiescence(cid, {
      ls,
      brainRoot: getBrainRoot()
    });
    if (!quiescence.quiescent) {
      const liveRatio = Number(wmPre?.fillRatio) || 0;
      if (liveRatio < EMERGENCY_HANDOFF_CEILING_RATIO) {
        return {
          ok: false,
          deferred: true,
          reason: 'async_work_in_progress',
          blockingReasons: quiescence.blockingReasons,
          inFlightTasks: quiescence.inFlightTasks,
          runningSubagents: quiescence.runningSubagents,
          pendingHighPriorityWakeups: quiescence.pendingHighPriorityWakeups
        };
      }
      emergencyBlockingReasons = quiescence.blockingReasons;
    }
  }

  heartbeat();
  const relay = compileLosslessRelay(cid, {
    callerAllowInner,
    enforceAuth,
    includeMarkdown: false
  });

  const tags = Array.isArray(srcConv?.metadata?.tags) ? srcConv.metadata.tags : [];
  if (!forceManual && tags.includes('muse-auto-relay') && (relay.verbatimTurnCount || 0) <= 1) {
    return { ok: false, skipped: true, reason: 'fresh_relay_guard' };
  }

  // Pre-validate Gate 1 before calling CreateConversation so corrupt sources never spawn orphan child windows
  if (!dryRunNoPrompt && (relay.verifiedComplete !== true || !existsSync(relay.relayFilePath))) {
    throw new Error(
      `[Gate 1 失败] 无损卷轴未通过完整性校验 (verifiedComplete=${relay.verifiedComplete}, corruptedLines=${relay.corruptedLines})`
    );
  }

  const wm = wmPre || fastReadLatestTokenWatermark(cid);
  const rawTitle =
    String(srcConv?.annotations?.title || '').trim() ||
    String(relay.title || '').trim() ||
    String(srcConv?.state?.summary || '').trim().slice(0, 38) ||
    `会话 ${cid.slice(0, 8)}`;
  const cleanOldTitle = rawTitle.replace(/^\[已接力可删\]\s*/g, '').trim();

  // Persistent generation from relay_manifests / ancestor chain depth (closes N03)
  let knownParentGen = typeof relay.relayGeneration === 'number' ? relay.relayGeneration : null;
  if (knownParentGen === null) {
    try {
      const dbGen = openHubDb();
      try {
        const mGen = dbGen
          .prepare(`SELECT relay_generation FROM relay_manifests WHERE conversation_id = ?`)
          .get(cid);
        if (mGen && Number.isFinite(Number(mGen.relay_generation))) {
          knownParentGen = Number(mGen.relay_generation);
        }
      } finally {
        dbGen.close();
      }
    } catch {}
  }
  const childTitle = buildSuccessorTitle(cleanOldTitle, knownParentGen);

  const projectId = String(srcConv?.metadata?.projectId || '').trim();
  const environmentId = String(srcConv?.metadata?.environmentId || '').trim();
  const preferredModel = String(wm?.model || relay.model || 'pro').trim() || 'pro';
  const displayPeakPct =
    Math.max(Number(wm?.fillPct) || 0, Number(relay.peakFillPct) || 0) || 90;

  const isResearch = Boolean(
    relay.isResearchSession ||
      isResearchSessionForRelay({
        conversationId: cid,
        title: cleanOldTitle,
        projectId
      })
  );

  const canSafelyDeleteOld = emergencyBlockingReasons.length === 0;
  const emergencyAsyncNotice = !canSafelyDeleteOld
    ? [
        `> ⚠️ **[源窗口后台动作未完结保底提醒]** 源窗口已达 \`${displayPeakPct}%\` 极限水位触发保底接力，但后台仍有未完结动作（\`${emergencyBlockingReasons.join(', ')}\`）。源窗口**暂未**标记为 \`[已接力可删]\`，请待上述后台动作跑完落盘后再删除源窗口。`,
        ``
      ]
    : [];

  const autoBootstrapPrompt = [
    `[III · MUSE 自动无损继承会话（${isResearch ? '科研' : '工程'}防幻觉交接） — 源窗口《${cleanOldTitle}》(\`${cid}\`, 峰值 \`${displayPeakPct}%\`)]`,
    ...emergencyAsyncNotice,
    RESEARCH_HANDOFF_VERBATIM_CLAUSE,
    ``,
    `请按以下无损接力规范立即执行初始化（只读核验、不要执行修改操作，严禁只输出“已完整读取、已核对”之类的空洞回执，汇报完毕后停下等待我的确认与下一步指令）：`,
    `1. 直接用 \`read_file\` 读取已独立封存的 100% 原话无损接力卷轴：\`${relay.relayFilePath}\`（含源窗口共 ${relay.verbatimTurnCount || '全部'} 轮完整原话与前序脉络；严禁读取原始 \`transcript*.jsonl\`）；`,
    `2. 核对卷轴第二节列出的磁盘现存终版代码/文档/状态文件路径（以磁盘现存文件为唯一真值）；`,
    `3. 严格按上述防幻觉交接要求，承接上一窗口最后一轮收尾对话与结论向我完整输出总结描述：① 总结并描述你对当前工作的核心理解（目标、技术/设计路线、已锁定边界及上一轮收尾落点），确认没有理解偏差；② 总结我们已经做了哪些事（对照已落盘成果与当前真实状态）；③ 列清楚后面还要做什么事（未来步骤规划与当前待推进节点）；并在末尾核实源窗口是否已通过完整性门禁标为可安全清理。`
  ].join('\n');

  const relayTag = `from:${cid}`;
  const baseReq = {
    title: childTitle,
    tags: ['muse-auto-relay', relayTag],
    ...(projectId ? { projectId } : {}),
    ...(projectId && environmentId ? { environmentId } : {}),
    ...(dryRunNoPrompt ? {} : { prompt: [{ text: autoBootstrapPrompt }] })
  };

  heartbeat();

  let childId = '';
  // Remote idempotency check before retry if previous attempt may have created child before timing out (M03)
  if (!dryRunNoPrompt && attemptNumber > 1) {
    const existingRemote = await findExistingRemoteRelayChild(ls, cid);
    if (existingRemote?.childId) {
      childId = existingRemote.childId;
    }
  }

  if (!childId) {
    let createdResp = null;
    try {
      createdResp = await callConversationService(ls, 'CreateConversation', {
        ...baseReq,
        model: preferredModel
      });
    } catch (err) {
      if (!dryRunNoPrompt) {
        const existingAfterErr = await findExistingRemoteRelayChild(ls, cid);
        if (existingAfterErr?.childId) {
          childId = existingAfterErr.childId;
        }
      }
      if (!childId) {
        if (preferredModel !== 'pro' && isModelIncompatibilityError(err)) {
          createdResp = await callConversationService(ls, 'CreateConversation', {
            ...baseReq,
            model: 'pro'
          });
        } else {
          throw err;
        }
      }
    }
    if (!childId) {
      const rawChildId = String(
        createdResp?.conversation?.id || createdResp?.id || ''
      ).trim();
      if (!rawChildId) {
        throw new Error('CreateConversation 未返回新会话 ID');
      }
      childId = assertCanonicalUuid(rawChildId, '新继承会话 UUID');
    }
  }

  if (dryRunNoPrompt) {
    return {
      ok: true,
      dryRunNoPrompt: true,
      sourceConversationId: cid,
      childConversationId: childId,
      childTitle,
      oldMarkedTitle: cleanOldTitle,
      canSafelyDeleteOld: false,
      relayFilePath: relay.relayFilePath,
      wastePct: relay.wastePct,
      estimatedContextReductionPct: relay.estimatedContextReductionPct,
      fillPct: displayPeakPct,
      continuationPrompt: relay.continuationPrompt
    };
  }

  // =========================================================================
  // Strict 4-Gate Durability Verification BEFORE marking `[已接力可删]` (closes C07, M03)
  // =========================================================================
  heartbeat();

  // Gate 1: Verified complete lossless scroll & SHA-256 on disk
  if (relay.verifiedComplete !== true || !existsSync(relay.relayFilePath)) {
    throw new Error(
      `[Gate 1 失败] 无损卷轴未通过完整性校验 (verifiedComplete=${relay.verifiedComplete}, corruptedLines=${relay.corruptedLines})`
    );
  }
  const diskRelaySha = computeFileSha256Sync(relay.relayFilePath);
  if (diskRelaySha !== relay.relaySha256) {
    throw new Error('[Gate 1 失败] 磁盘无损卷轴 SHA-256 与编译清单不一致');
  }

  // Gate 2: Persist `relay_parent:${childId}` in SQLite WITHOUT swallowing errors
  {
    const dbGate2 = openHubDb();
    try {
      const nowIso = new Date().toISOString();
      dbGate2.prepare(`
        INSERT INTO hub_state (key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
      `).run(`relay_parent:${childId}`, JSON.stringify(cid), nowIso);

      const verifyParentRow = dbGate2
        .prepare(`SELECT value_json FROM hub_state WHERE key = ?`)
        .get(`relay_parent:${childId}`);
      if (!verifyParentRow || JSON.parse(verifyParentRow.value_json) !== cid) {
        throw new Error('[Gate 2 失败] relay_parent 谱系写入 SQLite 读回核验失败');
      }
    } finally {
      dbGate2.close();
    }
  }

  // Gate 3: `GetConversation(childId)` confirms remote child exists
  heartbeat();
  const remoteChild = await callConversationService(ls, 'GetConversation', {
    conversationId: childId
  });
  const remoteConfirmed = Boolean(
    remoteChild &&
      typeof remoteChild === 'object' &&
      (remoteChild.id === childId ||
        remoteChild.conversation?.id === childId ||
        remoteChild.metadata ||
        remoteChild.state)
  );
  if (!remoteConfirmed) {
    throw new Error(`[Gate 3 失败] GetConversation(${childId}) 未能确认远端新会话存在`);
  }

  // Gate 4: Single `BEGIN IMMEDIATE` transaction verifies lease_owner and marks completed + auto_handoff_child
  {
    const dbGate4 = openHubDb();
    const nowIso = new Date().toISOString();
    try {
      dbGate4.exec('BEGIN IMMEDIATE');
      try {
        const jobRow = dbGate4
          .prepare(`SELECT status, lease_owner FROM relay_jobs WHERE source_cid = ?`)
          .get(cid);
        if (!jobRow || (jobRow.lease_owner !== leaseOwner && !forceManual)) {
          throw new Error('[Gate 4 失败] relay_jobs 租约所有权校验未通过，拒绝提交完成态');
        }

        dbGate4.prepare(`
          INSERT INTO hub_state (key, value_json, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
        `).run(`relay_parent:${childId}`, JSON.stringify(cid), nowIso);

        dbGate4.prepare(`
          UPDATE relay_jobs
          SET status = 'completed',
              child_cid = ?,
              child_title = ?,
              fill_pct = ?,
              relay_path = ?,
              lease_expires_ms = 0,
              last_error = '',
              updated_at = ?
          WHERE source_cid = ?
        `).run(childId, childTitle, displayPeakPct, relay.relayFilePath, nowIso, cid);

        dbGate4.prepare(`
          INSERT INTO hub_state (key, value_json, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
        `).run(
          `auto_handoff_child:${cid}`,
          JSON.stringify({
            childConversationId: childId,
            childTitle,
            fillPct: displayPeakPct,
            relayFilePath: relay.relayFilePath,
            relaySha256: relay.relaySha256,
            verifiedComplete: true,
            canSafelyDeleteOld,
            ...(emergencyBlockingReasons.length > 0
              ? { pendingAsyncReasons: emergencyBlockingReasons }
              : {}),
            createdAt: nowIso
          }),
          nowIso
        );

        dbGate4.prepare(`DELETE FROM hub_state WHERE key = ?`).run(`auto_handoff_inflight:${cid}`);
        dbGate4.prepare(`DELETE FROM hub_state WHERE key = ?`).run(`auto_watcher_pid:${cid}`);

        dbGate4.exec('COMMIT');
      } catch (txErr) {
        try { dbGate4.exec('ROLLBACK'); } catch {}
        throw txErr;
      }
    } finally {
      dbGate4.close();
    }
  }

  // ONLY AFTER all 4 durability gates succeed AND async actions are quiescent (`canSafelyDeleteOld`),
  // prefix `[已接力可删] ` on the old conversation!
  const markedTitle = `[已接力可删] ${cleanOldTitle}`.slice(0, 90);
  let oldTitleUpdated = false;
  if (canSafelyDeleteOld) {
    try {
      await callConversationService(ls, 'UpdateConversation', {
        conversationId: cid,
        annotations: {
          title: markedTitle
        }
      });
      oldTitleUpdated = true;
    } catch {
      // non-fatal sidebar title rename after all 4 persistence gates have committed
    }
  }

  return {
    ok: true,
    sourceConversationId: cid,
    childConversationId: childId,
    childTitle,
    oldMarkedTitle: oldTitleUpdated ? markedTitle : cleanOldTitle,
    canSafelyDeleteOld,
    ...(emergencyBlockingReasons.length > 0
      ? { pendingAsyncReasons: emergencyBlockingReasons }
      : {}),
    verifiedComplete: true,
    relayFilePath: relay.relayFilePath,
    relaySha256: relay.relaySha256,
    wastePct: relay.wastePct,
    estimatedContextReductionPct: relay.estimatedContextReductionPct,
    fillPct: displayPeakPct,
    continuationPrompt: relay.continuationPrompt
  };
}

/**
 * Unified persistent `relay_jobs` lease worker shared by Stop/Watcher background processes
 * and manual `/api/muse/spawn-relay` calls (closes M03, C07).
 */
export async function processRelayJob(
  sourceConversationId,
  {
    forceManual = false,
    dryRunNoPrompt = false,
    callerAllowInner = false,
    enforceAuth = false,
    isBackgroundWorker = false
  } = {}
) {
  const cid = assertCanonicalUuid(sourceConversationId);

  if (enforceAuth && !callerAllowInner) {
    const dbAuth = openHubDb();
    try {
      if (
        isConversationOrAncestorPrivate(dbAuth, cid, {
          brainRoot: getBrainRoot(),
          relaysDir: ensureRelaysDir()
        })
      ) {
        throw createNotFoundOrLockedError();
      }
    } finally {
      dbAuth.close();
    }
  }

  if (dryRunNoPrompt) {
    return executeRelaySpawnFlow(cid, {
      forceManual,
      dryRunNoPrompt: true,
      callerAllowInner,
      enforceAuth
    });
  }

  const leaseOwner = `${process.pid}:${randomUUID().slice(0, 8)}`;
  const LEASE_DURATION_MS = 45_000;
  const maxWaitMs = isBackgroundWorker ? LEASE_DURATION_MS + 5_000 : 10_000;
  const waitStartedAt = Date.now();
  let attemptNumber = 1;

  while (true) {
    let claimAction = 'retry';
    let sleepForMs = 350;
    let completedPayload = null;
    let skipPayload = null;

    const db = openHubDb();
    try {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`
          INSERT INTO relay_jobs (source_cid, status, fill_pct, updated_at)
          VALUES (?, 'pending', 90, ?)
          ON CONFLICT(source_cid) DO NOTHING
        `).run(cid, nowIso);

        const job = db.prepare(`SELECT * FROM relay_jobs WHERE source_cid = ?`).get(cid);
        const handoffRow = db
          .prepare(`SELECT value_json FROM hub_state WHERE key = ?`)
          .get(`auto_handoff_child:${cid}`);
        let handoffInfo = null;
        if (handoffRow?.value_json) {
          try { handoffInfo = JSON.parse(handoffRow.value_json); } catch {}
        }

        if (job.status === 'completed' && job.child_cid) {
          const relayFilePath =
            job.relay_path || handoffInfo?.relayFilePath || resolveContainedPath(ensureRelaysDir(), `${cid}.md`);
          const isRes = isResearchSessionForRelay({ conversationId: cid, title: job.child_title || '' });
          completedPayload = {
            ok: true,
            idempotentExisting: true,
            sourceConversationId: cid,
            childConversationId: job.child_cid,
            childTitle: job.child_title || handoffInfo?.childTitle || '',
            canSafelyDeleteOld: Boolean(handoffInfo?.canSafelyDeleteOld),
            verifiedComplete: Boolean(handoffInfo?.verifiedComplete),
            relayFilePath,
            fillPct: job.fill_pct || handoffInfo?.fillPct || 90,
            continuationPrompt: buildRelayContinuationPrompt({
              title: stripRelayTitleDecorations(job.child_title || '').baseTitle,
              conversationId: cid,
              relayFilePath,
              isResearch: isRes
            })
          };
          claimAction = 'return_completed';
        } else if (
          job.status === 'pending' ||
          (job.status === 'leased' && Number(job.lease_expires_ms) <= nowMs) ||
          (forceManual && job.status === 'failed')
        ) {
          attemptNumber = (Number(job.attempts) || 0) + 1;
          db.prepare(`
            UPDATE relay_jobs
            SET status = 'leased',
                lease_owner = ?,
                lease_expires_ms = ?,
                attempts = ?,
                updated_at = ?
            WHERE source_cid = ?
          `).run(leaseOwner, nowMs + LEASE_DURATION_MS, attemptNumber, nowIso, cid);
          claimAction = 'claimed';
        } else if (job.status === 'failed' && !forceManual) {
          skipPayload = {
            ok: false,
            skipped: true,
            reason: 'previously_failed',
            lastError: job.last_error || ''
          };
          claimAction = 'return_skipped';
        } else {
          // status === 'leased' by another live worker with lease_expires_ms > nowMs
          const remMs = Math.max(100, Number(job.lease_expires_ms) - nowMs);
          sleepForMs = Math.min(500, remMs + 50);
          claimAction = 'wait_for_lease';
        }

        db.exec('COMMIT');
      } catch (txErr) {
        try { db.exec('ROLLBACK'); } catch {}
        throw txErr;
      }
    } finally {
      db.close();
    }

    if (claimAction === 'return_completed') return completedPayload;
    if (claimAction === 'return_skipped') return skipPayload;
    if (claimAction === 'claimed') break;

    const elapsed = Date.now() - waitStartedAt;
    if (elapsed >= maxWaitMs) {
      return {
        ok: false,
        busy: true,
        reason: 'lease_held_by_live_worker',
        sourceConversationId: cid
      };
    }
    await sleepMs(Math.min(sleepForMs, maxWaitMs - elapsed));
  }

  try {
    const outcome = await executeRelaySpawnFlow(cid, {
      forceManual,
      dryRunNoPrompt: false,
      callerAllowInner,
      enforceAuth,
      leaseOwner,
      attemptNumber
    });

    if (outcome?.deferred) {
      const dbDefer = openHubDb();
      try {
        dbDefer
          .prepare(`
            UPDATE relay_jobs
            SET status = 'pending',
                lease_owner = '',
                lease_expires_ms = 0,
                attempts = ?,
                updated_at = ?
            WHERE source_cid = ? AND lease_owner = ? AND status = 'leased'
          `)
          .run(Math.max(0, attemptNumber - 1), new Date().toISOString(), cid, leaseOwner);
      } finally {
        dbDefer.close();
      }
      return outcome;
    }

    if (outcome?.skipped) {
      const dbClean = openHubDb();
      try {
        dbClean
          .prepare(`DELETE FROM relay_jobs WHERE source_cid = ? AND lease_owner = ? AND status = 'leased'`)
          .run(cid, leaseOwner);
      } finally {
        dbClean.close();
      }
    }
    return outcome;
  } catch (err) {
    const safeErrMsg = redactSecrets(String(err?.message || err)).slice(0, 500);
    try {
      const dbFail = openHubDb();
      const nowIso = new Date().toISOString();
      try {
        dbFail.exec('BEGIN IMMEDIATE');
        try {
          dbFail.prepare(`
            UPDATE relay_jobs
            SET status = 'failed',
                lease_expires_ms = 0,
                last_error = ?,
                updated_at = ?
            WHERE source_cid = ? AND status != 'completed' AND (lease_owner = ? OR lease_owner = '')
          `).run(safeErrMsg, nowIso, cid, leaseOwner);

          dbFail.prepare(`
            INSERT INTO hub_state (key, value_json, updated_at)
            VALUES ('last_auto_relay_error', ?, ?)
            ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
          `).run(
            JSON.stringify({ source: 'processRelayJob', convId: cid, error: safeErrMsg }),
            nowIso
          );

          dbFail.exec('COMMIT');
        } catch {
          try { dbFail.exec('ROLLBACK'); } catch {}
        }
      } finally {
        dbFail.close();
      }
    } catch {}
    throw err;
  }
}

/**
 * Compiles 100% verbatim lossless relay scroll (`data/relays/<cid>.md`) outside Antigravity's `brain/` folder,
 * creates a brand-new inherited Antigravity conversation preserving project & model, sends the initial
 * lossless handoff prompt, and tags the old conversation title `[已接力可删]` only after all 4 durability gates pass.
 */
export async function spawnInheritedConversation(
  sourceConversationId,
  { forceManual = false, dryRunNoPrompt = false, callerAllowInner = false, enforceAuth = false } = {}
) {
  return processRelayJob(sourceConversationId, {
    forceManual,
    dryRunNoPrompt,
    callerAllowInner,
    enforceAuth,
    isBackgroundWorker: false
  });
}

function setBoundedAnatomyCache(cid, mtimeMs, size, summaryItem) {
  const entryBytes = Buffer.byteLength(JSON.stringify(summaryItem), 'utf8') + 128;
  if (entryBytes > ANATOMY_CACHE_MAX_BYTES) {
    return;
  }
  if (ANATOMY_SUMMARY_CACHE.has(cid)) {
    const prev = ANATOMY_SUMMARY_CACHE.get(cid);
    anatomyCacheTotalBytes = Math.max(0, anatomyCacheTotalBytes - (prev.entryBytes || 0));
    ANATOMY_SUMMARY_CACHE.delete(cid);
  }
  while (
    ANATOMY_SUMMARY_CACHE.size > 0 &&
    (ANATOMY_SUMMARY_CACHE.size >= ANATOMY_CACHE_MAX_ENTRIES ||
      anatomyCacheTotalBytes + entryBytes > ANATOMY_CACHE_MAX_BYTES)
  ) {
    const oldestKey = ANATOMY_SUMMARY_CACHE.keys().next().value;
    const oldest = ANATOMY_SUMMARY_CACHE.get(oldestKey);
    anatomyCacheTotalBytes = Math.max(0, anatomyCacheTotalBytes - (oldest?.entryBytes || 0));
    ANATOMY_SUMMARY_CACHE.delete(oldestKey);
  }
  ANATOMY_SUMMARY_CACHE.set(cid, { mtimeMs, size, entryBytes, summaryItem });
  anatomyCacheTotalBytes += entryBytes;
}

/**
 * Lists recent top-level Antigravity conversations with lightweight anatomy metrics for III · MUSE Sanctum.
 * Enforces chain privacy filtering (`callerAllowInner`) and dual-bounded cache (`<= 24` entries, `<= 256 KiB`, closes C03, C11).
 */
export function listRecentConversationsAnatomy(
  limit = 12,
  excludeConversationId = '',
  { callerAllowInner = false } = {}
) {
  const brainRoot = getBrainRoot();
  const relaysDir = ensureRelaysDir();
  const normExclude = String(excludeConversationId || '').trim().toLowerCase();
  const summaries = loadConversationSummariesMap(Math.max(limit * 3, 40));
  const candidateIds = [];

  const db = openHubDb();
  try {
    const isAllowedCid = (rawCid) => {
      if (!isValidCanonicalUuid(rawCid)) return false;
      const c = rawCid.trim().toLowerCase();
      if (c === normExclude) return false;
      try {
        resolveContainedPath(brainRoot, c);
        const logsDir = resolveContainedPath(brainRoot, join(c, '.system_generated', 'logs'));
        if (!existsSync(logsDir)) return false;
      } catch {
        return false;
      }
      if (!callerAllowInner && isConversationOrAncestorPrivate(db, c, { brainRoot, relaysDir })) {
        return false;
      }
      return true;
    };

    for (const rawCid of summaries.keys()) {
      if (isAllowedCid(rawCid)) {
        candidateIds.push(rawCid.trim().toLowerCase());
      }
      if (candidateIds.length >= limit) break;
    }

    // Fallback if summaries DB wasn't populated
    if (candidateIds.length === 0 && existsSync(brainRoot)) {
      const dirs = readdirSync(brainRoot)
        .filter((d) => isValidCanonicalUuid(d) && d.toLowerCase() !== normExclude)
        .map((d) => {
          const cidLower = d.toLowerCase();
          try {
            resolveContainedPath(brainRoot, cidLower);
            const tf = resolveContainedPath(
              brainRoot,
              join(cidLower, '.system_generated', 'logs', 'transcript_full.jsonl')
            );
            const tc = resolveContainedPath(
              brainRoot,
              join(cidLower, '.system_generated', 'logs', 'transcript.jsonl')
            );
            const p = existsSync(tf) ? tf : existsSync(tc) ? tc : '';
            return { id: cidLower, mtime: p ? statSync(p).mtimeMs : 0 };
          } catch {
            return { id: cidLower, mtime: 0 };
          }
        })
        .filter((x) => x.mtime > 0)
        .sort((a, b) => b.mtime - a.mtime);

      for (const d of dirs) {
        if (!callerAllowInner && isConversationOrAncestorPrivate(db, d.id, { brainRoot, relaysDir })) {
          continue;
        }
        candidateIds.push(d.id);
        if (candidateIds.length >= limit) break;
      }
    }
  } finally {
    db.close();
  }

  const results = [];
  for (const cid of candidateIds) {
    let tfPath = '';
    let tcPath = '';
    let relayPath = '';
    try {
      tfPath = resolveContainedPath(brainRoot, join(cid, '.system_generated', 'logs', 'transcript_full.jsonl'));
      tcPath = resolveContainedPath(brainRoot, join(cid, '.system_generated', 'logs', 'transcript.jsonl'));
      relayPath = resolveContainedPath(relaysDir, `${cid}.md`);
    } catch {
      continue;
    }
    const p = existsSync(tfPath) ? tfPath : existsSync(tcPath) ? tcPath : '';
    if (!p) continue;
    let st;
    try { st = statSync(p); } catch { continue; }

    const cached = ANATOMY_SUMMARY_CACHE.get(cid);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      results.push({
        ...cached.summaryItem,
        title: summaries.get(cid)?.title || cached.summaryItem.title,
        hasCompiledRelay: existsSync(relayPath)
      });
      continue;
    }
    let rep = null;
    try {
      rep = inspectConversation(cid, summaries.get(cid) || null);
    } catch {
      continue;
    }
    if (!rep) continue;
    const { dialogueTurns: _omitTurns, allWorkspaceFiles: _omitAllWs, ...summaryItem } = rep;
    setBoundedAnatomyCache(cid, st.mtimeMs, st.size, summaryItem);
    results.push(summaryItem);
  }
  if (typeof global.gc === 'function') {
    global.gc();
  }
  return results;
}

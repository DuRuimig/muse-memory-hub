#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isValidCanonicalUuid, resolveContainedPath } from './auth-policy.mjs';
import { compileLosslessRelay, RELAYS_DIR } from './relay-engine.mjs';

const TRANSCRIPT_PATH_RE = /\/brain\/([0-9a-f-]{36})\/\.system_generated\/logs\/transcript[^/]*$/i;

function normalizeCandidatePaths(rawPath = '') {
  let clean = String(rawPath || '').trim();
  if (clean.length >= 2 && clean.startsWith('"') && clean.endsWith('"')) {
    try {
      const parsed = JSON.parse(clean);
      if (typeof parsed === 'string') clean = parsed;
    } catch {}
  }
  if (!clean) return [];

  const candidates = [];
  try {
    const abs = resolve(clean);
    candidates.push(abs);
    const parent = dirname(abs);
    if (existsSync(parent)) {
      try {
        const realParent = realpathSync(parent);
        const parentResolved = join(realParent, basename(abs));
        if (!candidates.includes(parentResolved)) candidates.push(parentResolved);
      } catch {}
    }
    if (existsSync(abs)) {
      try {
        const realFull = realpathSync(abs);
        if (!candidates.includes(realFull)) candidates.push(realFull);
      } catch {}
    }
  } catch {
    candidates.push(clean);
  }
  return candidates;
}

function findExistingFallbackRelayPath(targetCid) {
  if (!isValidCanonicalUuid(targetCid)) return '';
  const relaysDir = process.env.MUSE_RELAYS_DIR || RELAYS_DIR;
  if (!existsSync(relaysDir)) return '';
  for (const fname of [`${targetCid}.md`, `${targetCid}.md.prev`]) {
    try {
      const candidate = resolveContainedPath(relaysDir, fname);
      if (existsSync(candidate)) return candidate;
    } catch {
      // ignore invalid/symlink path
    }
  }
  return '';
}

function emitDecisionAndExit(decision, reason) {
  const out = reason ? { decision, reason } : { decision };
  process.stdout.write(JSON.stringify(out) + '\n');
  process.exit(0);
}

function reportSizeLabel(kb) {
  const num = Number(kb) || 0;
  return num >= 1024 ? `${(num / 1024).toFixed(2)} MB` : `${num} KB`;
}

/**
 * III · MUSE — Antigravity PreToolUse Context Guard Hook (Fail-Closed on unbounded transcript* dumps, closes M04)
 */
try {
  const raw = readFileSync(0, 'utf8').trim();
  const payload = raw ? JSON.parse(raw) : {};
  const toolCall = payload.toolCall || {};
  const rawToolName = String(toolCall.name || '').toLowerCase();
  const toolName = rawToolName.replace(/^.*:/, '');

  if (toolName !== 'read_file' && toolName !== 'view_file') {
    emitDecisionAndExit('allow');
  }

  let args = toolCall.args || toolCall.arguments || {};
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { args = {}; }
  }

  const rawTargetPath = String(
    args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.file_path ?? ''
  );
  const candidates = normalizeCandidatePaths(rawTargetPath);

  let transcriptMatch = null;
  for (const cand of candidates) {
    const m = cand.match(TRANSCRIPT_PATH_RE);
    if (m) {
      transcriptMatch = m;
      break;
    }
  }

  if (transcriptMatch) {
    const rawStart = args.StartLine ?? args.startLine;
    const rawEnd = args.EndLine ?? args.endLine;
    const hasStart = rawStart !== undefined && rawStart !== null && rawStart !== '';
    const hasEnd = rawEnd !== undefined && rawEnd !== null && rawEnd !== '';
    const startLine = Number(rawStart);
    const endLine = Number(rawEnd);
    const hasExplicitRange =
      hasStart &&
      hasEnd &&
      Number.isInteger(startLine) &&
      Number.isInteger(endLine) &&
      startLine >= 1 &&
      endLine >= startLine;
    const lineSpan = hasExplicitRange ? endLine - startLine + 1 : Infinity;

    // Allow surgical single-step line inspection ONLY when explicitly bounded to <= 45 lines
    if (hasExplicitRange && lineSpan <= 45) {
      emitDecisionAndExit('allow');
    }

    // UNCONDITIONAL FAIL-CLOSED DENY: never fall through to allow once oversized transcript* read is detected!
    let denyReason =
      '[III · MUSE 防爆拦截（Fail-Closed）] 已阻止无界读取原始 transcript* 施工日志。请显式传入 StartLine 与 EndLine 按需分段读取（单次跨度必须 <= 45 行）。';

    try {
      const targetCid = String(transcriptMatch[1] || '').trim().toLowerCase();
      try {
        const relay = compileLosslessRelay(targetCid, { includeMarkdown: false });
        const reductionNote =
          relay.estimatedContextReductionPct !== null && relay.estimatedContextReductionPct !== undefined
            ? `已物理剥离 ${relay.estimatedContextReductionPct}% 施工废料，`
            : '';
        const peakNote =
          relay.peakTokens && relay.peakTokens > 0
            ? `直接读入会吞噬 ~${relay.peakTokens.toLocaleString('en-US')} tokens 并诱发新旧草稿混淆幻觉`
            : '直接全量读入会吞噬巨量上下文并诱发草稿混淆幻觉';

        denyReason = [
          `[III · MUSE 防爆拦截] 已阻止直接全量读取原始施工日志 (${reportSizeLabel(relay.logSizeKb)}，${peakNote})。`,
          `MUSE 已为你现场提纯该会话的「100% 用户全部原话 + 每轮终版结论 + 磁盘现存真值文件索引」无损接力卷轴（${reductionNote}约 ~${(relay.relayTokens || 0).toLocaleString('en-US')} tokens），请直接调用 read_file 读取：${relay.relayFilePath}`,
          `（注：若确需核对某一步原始日志细节，请显式传入 StartLine 与 EndLine 且跨度 <= 45 行。）`
        ].join(' ');
      } catch {
        const fallbackPath = findExistingFallbackRelayPath(targetCid);
        if (fallbackPath) {
          denyReason = [
            `[III · MUSE 防爆拦截（Fail-Closed）] 已阻止全量读取原始 transcript* 施工日志（即时重新编译异常，已自动定位至现存历史归档卷轴）。`,
            `请直接调用 read_file 读取现存无损接力卷轴：${fallbackPath}`,
            `（或显式传入 StartLine 与 EndLine 且跨度 <= 45 行按需分段查阅原始日志。）`
          ].join(' ');
        } else {
          denyReason = [
            `[III · MUSE 防爆拦截（Fail-Closed）] 已阻止全量读取原始 transcript* 施工日志（源日志损坏或暂不可编译，且无历史归档卷轴）。`,
            `严禁全量加载原始日志；请显式传入 StartLine 与 EndLine 分段查阅（单次跨度必须 <= 45 行）。`
          ].join(' ');
        }
      }
    } catch {
      // Keep default fail-closed denyReason
    }

    emitDecisionAndExit('deny', denyReason);
  }

  emitDecisionAndExit('allow');
} catch {
  // Fail-open ONLY on non-transcript malformed hook stdin so normal tools are never bricked
  process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\n');
}

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT } from './db.mjs';

const HOME = homedir();
const NODE_BIN = process.execPath;
const MCP_SERVER_SCRIPT = join(PROJECT_ROOT, 'src/mcp-server.mjs');
const LIFECYCLE_HOOK_SCRIPT = join(PROJECT_ROOT, 'src/lifecycle-hook.mjs');
const TWIG_MCP_SCRIPT = join(HOME, '.local/share/twig-memory/local/mcp.mjs');
const HUB_SKILLS_DIR = join(PROJECT_ROOT, 'skills');
const MAX_BACKUPS_PER_FILE = 3;
const PARSE_ABORT_ERROR = 'Config parse failed; aborted to prevent data loss';

let backupSeq = 0;

/**
 * Strictly separates ENOENT (missing file -> returns defaultWhenMissing)
 * from corrupt/unparseable JSON (parseOk: false -> caller MUST abort without overwriting!).
 */
export function readJsonConfigStrict(filePath, defaultWhenMissing = {}) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        exists: false,
        parseOk: true,
        data: JSON.parse(JSON.stringify(defaultWhenMissing))
      };
    }
    return { exists: true, parseOk: false, data: null };
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, parseOk: false, data: null };
    }
    return { exists: true, parseOk: true, data: parsed };
  } catch {
    return { exists: true, parseOk: false, data: null };
  }
}

export function validateTomlSyntax(raw = '') {
  if (typeof raw !== 'string' || raw.includes('\0')) return false;
  const src = raw.replace(/^\uFEFF/, '');
  const lines = src.split(/\r?\n/);

  let inTripleDouble = false;
  let inTripleSingle = false;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (const rawLine of lines) {
    let i = 0;
    const len = rawLine.length;
    const startedAtTopLevel = !inTripleDouble && !inTripleSingle && bracketDepth === 0 && braceDepth === 0;
    let inDouble = false;
    let inSingle = false;
    let stripped = '';
    let topLevelEqualsCount = 0;
    let eqPosInStripped = -1;

    while (i < len) {
      if (inTripleDouble) {
        if (rawLine.startsWith('"""', i)) {
          let bs = 0;
          let k = i - 1;
          while (k >= 0 && rawLine[k] === '\\') { bs += 1; k -= 1; }
          if (bs % 2 === 0) {
            inTripleDouble = false;
            stripped += '""';
            i += 3;
            continue;
          }
        }
        i += 1;
        continue;
      }

      if (inTripleSingle) {
        if (rawLine.startsWith("'''", i)) {
          inTripleSingle = false;
          stripped += "''";
          i += 3;
          continue;
        }
        i += 1;
        continue;
      }

      if (inDouble) {
        if (rawLine[i] === '\\') {
          i += 2;
          continue;
        }
        if (rawLine[i] === '"') {
          inDouble = false;
        }
        stripped += 's';
        i += 1;
        continue;
      }

      if (inSingle) {
        if (rawLine[i] === "'") {
          inSingle = false;
        }
        stripped += 's';
        i += 1;
        continue;
      }

      if (rawLine[i] === '#') break;
      if (rawLine.startsWith('"""', i)) {
        inTripleDouble = true;
        stripped += '""';
        i += 3;
        continue;
      }
      if (rawLine.startsWith("'''", i)) {
        inTripleSingle = true;
        stripped += "''";
        i += 3;
        continue;
      }
      if (rawLine[i] === '"') {
        inDouble = true;
        stripped += '"';
        i += 1;
        continue;
      }
      if (rawLine[i] === "'") {
        inSingle = true;
        stripped += "'";
        i += 1;
        continue;
      }

      const ch = rawLine[i];
      if (ch === '[') bracketDepth += 1;
      else if (ch === ']') {
        bracketDepth -= 1;
        if (bracketDepth < 0) return false;
      } else if (ch === '{') braceDepth += 1;
      else if (ch === '}') {
        braceDepth -= 1;
        if (braceDepth < 0) return false;
      } else if (ch === '=' && bracketDepth === 0 && braceDepth === 0) {
        topLevelEqualsCount += 1;
        if (eqPosInStripped === -1) eqPosInStripped = stripped.length;
      }
      stripped += ch;
      i += 1;
    }

    if (inDouble || inSingle) return false;

    const trimmed = stripped.trim();
    if (!startedAtTopLevel || !trimmed) continue;

    if (trimmed.startsWith('[')) {
      if (bracketDepth !== 0 || braceDepth !== 0 || topLevelEqualsCount > 0) return false;
      if (trimmed.startsWith('[[')) {
        if (!trimmed.endsWith(']]')) return false;
        const inner = trimmed.slice(2, -2).trim();
        if (!inner || inner.includes('[') || inner.includes(']')) return false;
      } else {
        if (!trimmed.endsWith(']')) return false;
        const inner = trimmed.slice(1, -1).trim();
        if (!inner || inner.includes('[') || inner.includes(']')) return false;
      }
    } else {
      if (topLevelEqualsCount !== 1 || eqPosInStripped <= 0) return false;
      const lhs = stripped.slice(0, eqPosInStripped).trim();
      const rhs = stripped.slice(eqPosInStripped + 1).trim();
      if (!lhs || !rhs) return false;
      if (!/^[A-Za-z0-9_."'-\s]+$/.test(lhs)) return false;
    }
  }

  return !inTripleDouble && !inTripleSingle && bracketDepth === 0 && braceDepth === 0;
}

export function readTomlConfigStrict(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { exists: false, parseOk: true, text: '' };
    }
    return { exists: true, parseOk: false, text: null };
  }
  if (!validateTomlSyntax(raw)) {
    return { exists: true, parseOk: false, text: null };
  }
  return { exists: true, parseOk: true, text: raw };
}

function createTimestampedBackup(filePath) {
  if (!existsSync(filePath)) return null;
  const dir = dirname(filePath);
  const base = basename(filePath);
  const compactTs = new Date().toISOString().replace(/[-:.]/g, '');
  const seq = String((++backupSeq) % 100).padStart(2, '0');
  const bakName = `${base}.bak-memory-hub-${compactTs}-${seq}`;
  const bakPath = join(dir, bakName);
  copyFileSync(filePath, bakPath);

  // Retain at most MAX_BACKUPS_PER_FILE (3) recent timestamped backups
  try {
    const prefix = `${base}.bak-memory-hub-`;
    const backups = readdirSync(dir)
      .filter((name) => name.startsWith(prefix))
      .sort();
    while (backups.length > MAX_BACKUPS_PER_FILE) {
      const oldest = backups.shift();
      try {
        unlinkSync(join(dir, oldest));
      } catch {}
    }
  } catch {}

  return bakPath;
}

function writeFileAtomicSync(filePath, content, { backupExisting = true } = {}) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });

  let existingMode = null;
  if (existsSync(filePath)) {
    try {
      existingMode = statSync(filePath).mode;
    } catch {}
    if (backupExisting) {
      createTimestampedBackup(filePath);
    }
  }

  const tmpPath = `${filePath}.tmp.${process.pid}`;
  try {
    writeFileSync(tmpPath, content, 'utf8');
    if (existingMode !== null) {
      try { chmodSync(tmpPath, existingMode); } catch {}
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function hasCodexUserPromptSubmitLifecycleHook(hooksObj) {
  const list = hooksObj?.hooks?.UserPromptSubmit;
  if (!Array.isArray(list)) return false;
  return list.some((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.type === 'command' && typeof entry.command === 'string' && entry.command.includes('lifecycle-hook.mjs')) {
      return true;
    }
    if (!Array.isArray(entry.hooks)) return false;
    return entry.hooks.some(
      (h) => h && h.type === 'command' && typeof h.command === 'string' && h.command.includes('lifecycle-hook.mjs')
    );
  });
}

export function inspectAdapters({ homeDir = HOME } = {}) {
  // 1. Gemini (Antigravity)
  const geminiMcpPath = join(homeDir, '.gemini/config/mcp_config.json');
  const geminiSkillsPath = join(homeDir, '.gemini/config/skills.json');
  const geminiAgentsMd = join(homeDir, '.gemini/AGENTS.md');
  const geminiMcpRes = readJsonConfigStrict(geminiMcpPath, { mcpServers: {} });
  const geminiSkillsRes = readJsonConfigStrict(geminiSkillsPath, { entries: [] });

  const hasGeminiHubMcp = Boolean(
    geminiMcpRes.parseOk && geminiMcpRes.data?.mcpServers?.['ai-memory-hub']
  );
  const hasGeminiRouterSkill = Boolean(
    geminiSkillsRes.parseOk &&
    Array.isArray(geminiSkillsRes.data?.entries) &&
    geminiSkillsRes.data.entries.some(
      (e) => e && (e.path === HUB_SKILLS_DIR || (Array.isArray(e.include_only) && e.include_only.includes('personal-evolution')))
    )
  );

  // 2. Codex
  const codexAgentsMd = join(homeDir, '.codex/AGENTS.md');
  const codexRouterSkill = join(homeDir, '.codex/skills/ai-memory-router/SKILL.md');
  const codexConfigToml = join(homeDir, '.codex/config.toml');
  const codexHooksJson = join(homeDir, '.codex/hooks.json');
  const codexTomlRes = readTomlConfigStrict(codexConfigToml);
  const codexHooksRes = readJsonConfigStrict(codexHooksJson, { hooks: {} });
  const hasCodexMcp = Boolean(
    codexTomlRes.parseOk && codexTomlRes.text.includes('[mcp_servers.ai-memory-hub]')
  );
  const hasCodexHook = Boolean(
    codexHooksRes.exists && codexHooksRes.parseOk && hasCodexUserPromptSubmitLifecycleHook(codexHooksRes.data)
  );
  const hasCodexSynced = existsSync(codexAgentsMd) && existsSync(codexRouterSkill) && hasCodexMcp && hasCodexHook;

  // 3. Claude
  const claudeMd = join(homeDir, '.claude/CLAUDE.md');
  const claudeRouterSkill = join(homeDir, '.claude/skills/ai-memory-router/SKILL.md');
  const hasClaudeSynced = existsSync(claudeMd) && existsSync(claudeRouterSkill);

  // 4. ZCode
  const zcodeConfig = join(homeDir, '.zcode/v2/config.json');
  const zcodeMemories = join(homeDir, '.zcode/cli/memories/projects');
  const hasZcodeDetected = existsSync(zcodeConfig) || existsSync(zcodeMemories);

  return {
    portable_bundle_command: `${NODE_BIN} --no-warnings ${MCP_SERVER_SCRIPT}`,
    adapters: [
      {
        id: 'gemini',
        name: 'Gemini (Antigravity)',
        role: '当前主力大脑',
        detected: existsSync(join(homeDir, '.gemini')),
        synced: hasGeminiHubMcp && hasGeminiRouterSkill,
        details: {
          rules_linked: existsSync(geminiAgentsMd),
          mcp_mounted: hasGeminiHubMcp,
          skills_mounted: hasGeminiRouterSkill,
          parse_ok: geminiMcpRes.parseOk && geminiSkillsRes.parseOk,
          config_paths: [geminiMcpPath, geminiSkillsPath]
        }
      },
      {
        id: 'codex',
        name: 'OpenAI Codex',
        role: '历史主力源 (350 会话)',
        detected: existsSync(join(homeDir, '.codex')),
        synced: hasCodexSynced,
        details: {
          rules_linked: existsSync(codexAgentsMd),
          mcp_mounted: hasCodexMcp,
          hook_mounted: hasCodexHook,
          skill_installed: existsSync(codexRouterSkill),
          parse_ok: codexTomlRes.parseOk && codexHooksRes.parseOk,
          config_paths: [codexConfigToml, codexHooksJson, codexRouterSkill]
        }
      },
      {
        id: 'zcode',
        name: 'ZCode',
        role: '科研与工程源 (34 会话 + 12 记忆)',
        detected: hasZcodeDetected,
        synced: true,
        details: {
          memories_ingested: existsSync(zcodeMemories),
          config_paths: [zcodeMemories]
        }
      },
      {
        id: 'claude',
        name: 'Claude Code',
        role: '备用模型端',
        detected: existsSync(join(homeDir, '.claude')),
        synced: hasClaudeSynced,
        details: {
          claude_md_exists: existsSync(claudeMd),
          skill_installed: existsSync(claudeRouterSkill),
          config_paths: [claudeRouterSkill]
        }
      }
    ],
    universal_mcp_snippet: {
      mcpServers: {
        'ai-memory-hub': {
          command: NODE_BIN,
          args: ['--no-warnings', MCP_SERVER_SCRIPT]
        }
      }
    }
  };
}

export function syncAdapters(targets = ['gemini', 'codex', 'claude'], { homeDir = HOME } = {}) {
  const results = [];
  const routerSkillContent = readFileSync(join(HUB_SKILLS_DIR, 'ai-memory-router/SKILL.md'), 'utf8');

  if (targets.includes('gemini')) {
    const geminiMcpPath = join(homeDir, '.gemini/config/mcp_config.json');
    const geminiSkillsPath = join(homeDir, '.gemini/config/skills.json');

    const mcpRes = readJsonConfigStrict(geminiMcpPath, { mcpServers: {} });
    const skillsRes = readJsonConfigStrict(geminiSkillsPath, { entries: [] });

    const mcpServersInvalid =
      mcpRes.parseOk &&
      mcpRes.data.mcpServers !== undefined &&
      (!mcpRes.data.mcpServers || typeof mcpRes.data.mcpServers !== 'object' || Array.isArray(mcpRes.data.mcpServers));
    const skillsEntriesInvalid =
      skillsRes.parseOk &&
      skillsRes.data.entries !== undefined &&
      !Array.isArray(skillsRes.data.entries);

    if (!mcpRes.parseOk || !skillsRes.parseOk || mcpServersInvalid || skillsEntriesInvalid) {
      results.push({ target: 'gemini', ok: false, error: PARSE_ABORT_ERROR });
    } else {
      const mcpObj = mcpRes.data;
      mcpObj.mcpServers = mcpObj.mcpServers || {};
      mcpObj.mcpServers['ai-memory-hub'] = {
        command: NODE_BIN,
        args: ['--no-warnings', MCP_SERVER_SCRIPT]
      };
      if (existsSync(TWIG_MCP_SCRIPT)) {
        mcpObj.mcpServers['twig-memory'] = {
          command: NODE_BIN,
          args: [TWIG_MCP_SCRIPT]
        };
      }
      writeFileAtomicSync(geminiMcpPath, JSON.stringify(mcpObj, null, 2) + '\n');

      const skillsObj = skillsRes.data;
      const entries = Array.isArray(skillsObj.entries) ? skillsObj.entries : [];
      const codexSkillsPath = join(homeDir, '.codex/skills');

      const codexEntry = entries.find((e) => e && e.path === codexSkillsPath);
      if (codexEntry) {
        const inc = new Set(Array.isArray(codexEntry.include_only) ? codexEntry.include_only : []);
        for (const s of ['diagnosing-bugs', 'context-compressor', 'webapp-testing', 'personal-evolution', 'twig-memory']) {
          inc.add(s);
        }
        codexEntry.include_only = [...inc];
      } else {
        entries.push({
          path: codexSkillsPath,
          include_only: ['diagnosing-bugs', 'context-compressor', 'webapp-testing', 'personal-evolution', 'twig-memory']
        });
      }

      if (!entries.some((e) => e && e.path === HUB_SKILLS_DIR)) {
        entries.push({ path: HUB_SKILLS_DIR });
      }
      skillsObj.entries = entries;
      writeFileAtomicSync(geminiSkillsPath, JSON.stringify(skillsObj, null, 2) + '\n');

      const verifyMcp = readJsonConfigStrict(geminiMcpPath, {});
      const verifySkills = readJsonConfigStrict(geminiSkillsPath, {});
      const verified =
        verifyMcp.parseOk &&
        Boolean(verifyMcp.data?.mcpServers?.['ai-memory-hub']) &&
        verifySkills.parseOk &&
        Array.isArray(verifySkills.data?.entries) &&
        verifySkills.data.entries.some((e) => e && e.path === HUB_SKILLS_DIR);

      if (verified) {
        results.push({ target: 'gemini', ok: true });
      } else {
        results.push({ target: 'gemini', ok: false, error: 'Post-write verification of Gemini config failed' });
      }
    }
  }

  if (targets.includes('codex') && existsSync(join(homeDir, '.codex'))) {
    const codexConfigToml = join(homeDir, '.codex/config.toml');
    const codexHooksPath = join(homeDir, '.codex/hooks.json');

    const tomlRes = readTomlConfigStrict(codexConfigToml);
    const hooksRes = readJsonConfigStrict(codexHooksPath, { hooks: {} });

    const hooksFieldInvalid =
      hooksRes.parseOk &&
      hooksRes.data.hooks !== undefined &&
      (!hooksRes.data.hooks || typeof hooksRes.data.hooks !== 'object' || Array.isArray(hooksRes.data.hooks));
    const upsFieldInvalid =
      hooksRes.parseOk &&
      !hooksFieldInvalid &&
      hooksRes.data.hooks?.UserPromptSubmit !== undefined &&
      !Array.isArray(hooksRes.data.hooks.UserPromptSubmit);

    if (!tomlRes.parseOk || !hooksRes.parseOk || hooksFieldInvalid || upsFieldInvalid) {
      results.push({ target: 'codex', ok: false, error: PARSE_ABORT_ERROR });
    } else {
      const destSkillFile = join(homeDir, '.codex/skills/ai-memory-router/SKILL.md');
      writeFileAtomicSync(destSkillFile, routerSkillContent, { backupExisting: false });

      if (tomlRes.exists && !tomlRes.text.includes('[mcp_servers.ai-memory-hub]')) {
        const block = [
          '',
          '[mcp_servers.ai-memory-hub]',
          `command = "${NODE_BIN}"`,
          `args = ["--no-warnings", "${MCP_SERVER_SCRIPT}"]`,
          ''
        ].join('\n');
        writeFileAtomicSync(codexConfigToml, tomlRes.text.replace(/\s*$/, '\n') + block);
      }

      const hooksObj = hooksRes.data;
      hooksObj.hooks = hooksObj.hooks || {};
      const upsList = Array.isArray(hooksObj.hooks.UserPromptSubmit)
        ? hooksObj.hooks.UserPromptSubmit
        : [];
      const expectedCommand = `${NODE_BIN} --no-warnings ${LIFECYCLE_HOOK_SCRIPT}`;

      if (!hasCodexUserPromptSubmitLifecycleHook(hooksObj)) {
        upsList.push({
          hooks: [
            {
              type: 'command',
              command: expectedCommand,
              timeout: 5
            }
          ]
        });
        hooksObj.hooks.UserPromptSubmit = upsList;
        writeFileAtomicSync(codexHooksPath, JSON.stringify(hooksObj, null, 2) + '\n');
      } else if (!hooksRes.exists) {
        hooksObj.hooks.UserPromptSubmit = upsList;
        writeFileAtomicSync(codexHooksPath, JSON.stringify(hooksObj, null, 2) + '\n');
      }

      // M18: Re-read from disk and verify the actual UserPromptSubmit event & lifecycle-hook.mjs command exist!
      const diskVerify = readJsonConfigStrict(codexHooksPath, {});
      const hookVerified =
        diskVerify.exists &&
        diskVerify.parseOk &&
        hasCodexUserPromptSubmitLifecycleHook(diskVerify.data);

      if (hookVerified) {
        results.push({ target: 'codex', ok: true });
      } else {
        results.push({
          target: 'codex',
          ok: false,
          error: 'Post-write verification failed: UserPromptSubmit lifecycle-hook.mjs missing on disk'
        });
      }
    }
  }

  if (targets.includes('claude') && existsSync(join(homeDir, '.claude'))) {
    const destSkillFile = join(homeDir, '.claude/skills/ai-memory-router/SKILL.md');
    writeFileAtomicSync(destSkillFile, routerSkillContent, { backupExisting: false });
    results.push({ target: 'claude', ok: existsSync(destSkillFile) });
  }

  return {
    ok: results.every((r) => r.ok),
    results,
    status: inspectAdapters({ homeDir })
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const action = process.argv[2] || 'inspect';
  if (action === 'sync') {
    console.log(JSON.stringify(syncAdapters(), null, 2));
  } else {
    console.log(JSON.stringify(inspectAdapters(), null, 2));
  }
}

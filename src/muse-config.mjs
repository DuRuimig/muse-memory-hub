import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const HUB_ROOT = resolve(__dirname, '..');
const DEFAULT_LOCAL_CONFIG_PATH = join(HUB_ROOT, 'config', 'muse.config.local.json');

let cachedConfigPath = '';
let cachedMtimeMs = -1;
let cachedConfigObj = {};

function expandHomePath(rawPath, homeDir = homedir()) {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return '';
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/')) return join(homeDir, trimmed.slice(2));
  return isAbsolute(trimmed) ? trimmed : resolve(HUB_ROOT, trimmed);
}

/**
 * Loads optional local user overrides from `MUSE_CONFIG_PATH` or `config/muse.config.local.json`.
 * Never throws on missing or malformed files (Fail-Safe empty defaults for out-of-the-box clones).
 */
export function loadMuseLocalConfig() {
  const targetPath = process.env.MUSE_CONFIG_PATH
    ? resolve(process.env.MUSE_CONFIG_PATH)
    : DEFAULT_LOCAL_CONFIG_PATH;

  if (!existsSync(targetPath)) {
    cachedConfigPath = targetPath;
    cachedMtimeMs = -1;
    cachedConfigObj = {};
    return cachedConfigObj;
  }

  try {
    const st = statSync(targetPath);
    if (targetPath === cachedConfigPath && st.mtimeMs === cachedMtimeMs) {
      return cachedConfigObj;
    }
    const parsed = JSON.parse(readFileSync(targetPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      cachedConfigPath = targetPath;
      cachedMtimeMs = st.mtimeMs;
      cachedConfigObj = parsed;
      return cachedConfigObj;
    }
  } catch {
    // Ignore malformed local override and return clean empty config
  }
  return {};
}

/**
 * Resolves optional Obsidian / Markdown knowledge directories from:
 *   1. `explicitDirs` argument
 *   2. `process.env.MUSE_OBSIDIAN_DIRS` (JSON array or path-delimiter / comma separated list)
 *   3. `config/muse.config.local.json` -> `obsidianDirs`
 * Defaults to `[]` so zero personal directory paths are ever hardcoded.
 */
export function resolveObsidianDirs({ homeDir = homedir(), explicitDirs = null } = {}) {
  let rawEntries = [];

  if (Array.isArray(explicitDirs)) {
    rawEntries = explicitDirs;
  } else if (process.env.MUSE_OBSIDIAN_DIRS && process.env.MUSE_OBSIDIAN_DIRS.trim()) {
    const rawEnv = process.env.MUSE_OBSIDIAN_DIRS.trim();
    if (rawEnv.startsWith('[')) {
      try {
        const parsed = JSON.parse(rawEnv);
        if (Array.isArray(parsed)) rawEntries = parsed;
      } catch {
        rawEntries = [];
      }
    } else {
      const sep = rawEnv.includes(delimiter) ? delimiter : ',';
      rawEntries = rawEnv.split(sep).map((s) => s.trim()).filter(Boolean);
    }
  } else {
    const cfg = loadMuseLocalConfig();
    if (Array.isArray(cfg.obsidianDirs)) {
      rawEntries = cfg.obsidianDirs;
    }
  }

  const normalized = [];
  for (const entry of rawEntries) {
    if (typeof entry === 'string') {
      const abs = expandHomePath(entry, homeDir);
      if (abs) normalized.push({ path: abs, defaultVault: 'auto', scopePrefix: '' });
    } else if (entry && typeof entry === 'object' && typeof entry.path === 'string') {
      const abs = expandHomePath(entry.path, homeDir);
      if (abs) {
        normalized.push({
          path: abs,
          defaultVault: String(entry.defaultVault || 'auto').trim(),
          scopePrefix: String(entry.scopePrefix || '').trim()
        });
      }
    }
  }
  return normalized;
}

export function getMergedProjectSlugAliases(baseAliases = {}) {
  const cfg = loadMuseLocalConfig();
  const extra = cfg.projectSlugAliases;
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) {
    return baseAliases;
  }
  const merged = { ...baseAliases };
  for (const [slug, list] of Object.entries(extra)) {
    const key = String(slug || '').trim().toLowerCase();
    if (!key || !Array.isArray(list)) continue;
    const cleanList = list.map((x) => String(x || '').trim()).filter(Boolean);
    merged[key] = Array.from(new Set([...(merged[key] || []), ...cleanList]));
  }
  return merged;
}

export function getMergedScopeSet(baseSet, configKey) {
  const cfg = loadMuseLocalConfig();
  const extra = cfg[configKey];
  if (!Array.isArray(extra) || extra.length === 0) return baseSet;
  const merged = new Set(baseSet);
  for (const item of extra) {
    const clean = String(item || '').trim();
    if (clean) merged.add(clean);
  }
  return merged;
}

#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { openHubDb } from './db.mjs';
import {
  assertCanonicalUuid,
  createNotFoundOrLockedError,
  isConversationOrAncestorPrivate,
  isValidCanonicalUuid
} from './auth-policy.mjs';
import {
  autoRouteMemories,
  captureMemorySignal,
  searchHistoryArchive
} from './router-core.mjs';
import { runFullIngest } from './ingestor.mjs';
import {
  BRAIN_ROOT,
  RELAYS_DIR,
  compileLosslessRelay,
  listRecentConversationsAnatomy
} from './relay-engine.mjs';

const TOOLS = [
  {
    name: 'memory_auto_route',
    description:
      'Automatically retrieve scoped user habits, project states, or personal inner context based on conversation intent WITHOUT requiring the user to ask. Enforces strict scope isolation: work_code_research physically blocks personal_inner (emotion/relationship/growth); personal_emotion_growth and personal_tailored_design automatically unlock personal_inner.',
    inputSchema: {
      type: 'object',
      properties: {
        intent: {
          type: 'string',
          enum: ['general_chat', 'work_code_research', 'personal_emotion_growth', 'personal_tailored_design'],
          description:
            'general_chat: everyday non-code/non-research questions (ONLY unlocks global_base; keeps work_research and personal_inner asleep). work_code_research: coding, 3D reconstruction, papers, math, engineering (isolates personal emotion). personal_emotion_growth: emotions, relationships, attachment, self-reflection, life growth. personal_tailored_design: designing personal tools, IP content, or career plans that must match the user\'s own personality and inner preferences.'
        },
        topic: {
          type: 'string',
          description: 'Short keywords describing the current user request or active topic.'
        },
        cwd: {
          type: 'string',
          description: 'Optional current workspace directory (used for strict per-project isolation).'
        },
        session_id: {
          type: 'string',
          description: 'Optional unique conversation/thread ID (e.g. Conversation ID) so manual desktop widget switches bind strictly to this conversation without affecting other open windows.'
        },
        client: {
          type: 'string',
          description: 'Calling AI client name (e.g. gemini, codex, claude, zcode).'
        }
      },
      required: ['intent', 'topic']
    }
  },
  {
    name: 'memory_search_history',
    description:
      'Full-text search across the user\'s unified local AI session archive (Codex, ZCode, Claude, Gemini). Personal emotion sessions are blocked by default unless includePersonalInner is true (only set true for emotion/growth or user-tailored design tasks).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search keywords or phrase.' },
        platform: {
          type: 'string',
          enum: ['all', 'codex', 'zcode', 'claude', 'gemini'],
          description: 'Filter by source AI tool.'
        },
        includePersonalInner: {
          type: 'boolean',
          description: 'Keep false for pure research/code tasks; set true only when discussing personal growth/emotions or personal-fit design.'
        },
        include_personal_inner: {
          type: 'boolean',
          description: 'Snake_case alias of includePersonalInner (subject to session authorization).'
        },
        session_id: {
          type: 'string',
          description: 'Optional active conversation UUID used to verify session-scoped authorization.'
        },
        limit: { type: 'number', description: 'Max sessions to return (default 12).' }
      },
      required: ['query']
    }
  },
  {
    name: 'memory_capture_signal',
    description:
      'Persist a durable new user preference, workflow correction, compute setup, or confirmed insight into the appropriate isolated vault (global_base, work_research, or personal_inner). Never store raw chat transcripts or credentials.',
    inputSchema: {
      type: 'object',
      properties: {
        vault: {
          type: 'string',
          enum: ['global_base', 'work_research', 'personal_inner']
        },
        category: {
          type: 'string',
          description: 'e.g. habit_rule, project_state, compute_env, teaching_pref, persona_growth'
        },
        project_scope: { type: 'string', description: 'Project slug or global.' },
        title: { type: 'string', description: 'Concise rule or memory title.' },
        content: { type: 'string', description: 'Actionable memory content with context.' },
        source_platform: { type: 'string', description: 'e.g. gemini, codex, claude, zcode' }
      },
      required: ['vault', 'title', 'content']
    }
  },
  {
    name: 'memory_refresh_archive',
    description: 'Incrementally re-scan local Codex, ZCode, Claude, Gemini, and Obsidian directories into the unified local SQLite hub.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'memory_get_handoff',
    description:
      'Compile or retrieve a lossless verbatim relay scroll (100% user original prompts + final turn conclusions + live disk truth files, stripping 95%+ construction waste) for a previous Antigravity conversation. Omit conversation_id to automatically target the most recent previous conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: {
          type: 'string',
          description: 'Target Antigravity conversation UUID (optional; omit to auto-pick latest previous conversation).'
        },
        current_conversation_id: {
          type: 'string',
          description: 'Optional current conversation UUID to exclude when auto-picking.'
        },
        session_id: {
          type: 'string',
          description: 'Optional active conversation UUID used to verify session-scoped authorization.'
        }
      }
    }
  }
];

const DECLARED_TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

function sendJson(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Notifications have no id
  if (req.id === undefined || req.id === null) return;

  try {
    if (req.method === 'initialize') {
      const clientProto = req.params?.protocolVersion || '2024-11-05';
      sendJson({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: clientProto,
          capabilities: { tools: {} },
          serverInfo: {
            name: 'ai-memory-hub',
            version: '1.0.0'
          }
        }
      });
      return;
    }

    if (req.method === 'ping') {
      sendJson({ jsonrpc: '2.0', id: req.id, result: {} });
      return;
    }

    if (req.method === 'tools/list') {
      sendJson({
        jsonrpc: '2.0',
        id: req.id,
        result: { tools: TOOLS }
      });
      return;
    }

    if (req.method === 'tools/call') {
      const name = String(req.params?.name || '');
      if (!DECLARED_TOOL_NAMES.has(name)) {
        sendJson({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32602, message: `Unknown tool: ${name}` }
        });
        return;
      }

      const args = req.params?.arguments && typeof req.params.arguments === 'object'
        ? req.params.arguments
        : {};
      let payload;

      if (name === 'memory_auto_route') {
        payload = autoRouteMemories(args);
      } else if (name === 'memory_search_history') {
        payload = searchHistoryArchive({
          ...args,
          callerAllowInner: false,
          session_id: String(args.session_id || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim(),
          client: String(args.client || 'gemini').trim().toLowerCase() || 'gemini'
        });
      } else if (name === 'memory_capture_signal') {
        payload = captureMemorySignal(args);
      } else if (name === 'memory_refresh_archive') {
        payload = runFullIngest({ callerAllowInner: false });
      } else if (name === 'memory_get_handoff') {
        const rawTarget = String(args.conversation_id || '').trim().replace(/^conversation:\/\//i, '');
        let targetCid = rawTarget ? assertCanonicalUuid(rawTarget) : '';

        const rawCurrent = String(args.current_conversation_id || '').trim().replace(/^conversation:\/\//i, '');
        const currentCid = rawCurrent ? assertCanonicalUuid(rawCurrent, '当前会话 UUID') : '';

        const activeSessionId = String(
          args.session_id || currentCid || process.env.ANTIGRAVITY_CONVERSATION_ID || ''
        ).trim();
        const clientName = String(args.client || 'gemini').trim().toLowerCase() || 'gemini';

        const db = openHubDb();
        let callerAllowInner = false;
        const brainRoot = process.env.MUSE_BRAIN_ROOT || BRAIN_ROOT;
        const relaysDir = process.env.MUSE_RELAYS_DIR || RELAYS_DIR;
        try {
          if (activeSessionId) {
            const scopeRow = db
              .prepare(`SELECT personal_inner FROM session_scopes WHERE session_key = ?`)
              .get(`${clientName}:sid:${activeSessionId}`);
            callerAllowInner = Boolean(scopeRow && Number(scopeRow.personal_inner) === 1);
          }

          if (!targetCid) {
            const excludeCid = currentCid || (isValidCanonicalUuid(activeSessionId) ? activeSessionId.toLowerCase() : '');
            const recents = listRecentConversationsAnatomy(8, excludeCid, { callerAllowInner });
            const picked = recents.find((item) => {
              const candCid = String(item?.conversationId || '').trim().toLowerCase();
              if (!isValidCanonicalUuid(candCid)) return false;
              if (callerAllowInner) return true;
              return !isConversationOrAncestorPrivate(db, candCid, {
                brainRoot,
                relaysDir
              });
            });
            if (!picked) {
              throw createNotFoundOrLockedError();
            }
            targetCid = assertCanonicalUuid(picked.conversationId);
          } else if (!callerAllowInner) {
            if (isConversationOrAncestorPrivate(db, targetCid, { brainRoot, relaysDir })) {
              throw createNotFoundOrLockedError();
            }
          }
        } finally {
          db.close();
        }

        let compiled;
        try {
          compiled = compileLosslessRelay(targetCid, {
            callerAllowInner,
            enforceAuth: true,
            includeMarkdown: false
          });
        } catch (compileErr) {
          if (/找不到会话日志|未找到/.test(String(compileErr?.message || ''))) {
            throw createNotFoundOrLockedError();
          }
          throw compileErr;
        }
        const { markdown: _omitMd, ...meta } = compiled;
        payload = {
          ...meta,
          instruction: `请直接用 read_file 读取无损接力卷轴：${compiled.relayFilePath}（严禁读取原始 transcript.jsonl）。`
        };
      } else {
        const unknownErr = new Error(`Unknown tool: ${name}`);
        unknownErr.rpcCode = -32602;
        throw unknownErr;
      }

      sendJson({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }]
        }
      });
      return;
    }

    sendJson({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32601, message: `Method not found: ${req.method}` }
    });
  } catch (err) {
    sendJson({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: err?.rpcCode || -32000, message: err?.message || String(err) }
    });
  }
});

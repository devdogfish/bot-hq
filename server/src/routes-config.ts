import { Hono } from 'hono';
import { db, now } from './db.js';
import './db-config.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { env } from './env.js';
import { emitBot, getBotRow, listRoutines, listTasks } from './store.js';
import { computerState } from './computer.js';
import { chromeUrl, remoteAgentSettings, saveRemoteAgent } from './remote-agent.js';
import { releaseScreen } from './vnc.js';
import { libraryPath, libraryRoot } from './library.js';
import path from 'node:path';
import fsp from 'node:fs/promises';
import YAML from 'yaml';
import { engineInfo, engineKind, forgetEngineOptions, mcpToken, restartEngine, stopOwnScreen } from './engine.js';
import { isBotBusy } from './agent/loop.js';
import { listMemories } from './engine-memory.js';
import type { LibraryFile, Skill } from './types.js';
import { isSharingSecureInput } from './secure-input.js';

/**
 * Bot settings, skills, library, computer controls and memory maintenance.
 * Mounted next to routes.ts in index.ts; every path here needs a signed-in user.
 */
export const configApi = new Hono<AuthVars>();

for (const p of ['/bots/*', '/skills/*', '/computer/*']) configApi.use(p, requireUser);

const ownBot = (userId: string, id: string) => {
  const b = getBotRow(id);
  return b && b.user_id === userId ? b : null;
};

const toSkill = (s: any): Skill => ({ id: s.id, botId: s.bot_id, name: s.name, description: s.description ?? '', body: s.body, createdAt: s.created_at, updatedAt: s.updated_at ?? s.created_at });
const listSkills = (botId: string) => (db.prepare('SELECT * FROM skills WHERE bot_id=? ORDER BY created_at ASC').all(botId) as any[]).map(toSkill);

// ---------- settings bundle ----------

configApi.get('/bots/:id/settings', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  return c.json({
    memories: listMemories(b.id),
    skills: listSkills(b.id),
    routines: listRoutines(b.id),
    tasks: listTasks(b.id),
    // The agent keeps its own memory and trims its own context; there is nothing for the app to maintain.
    memory: { lastConsolidatedAt: null, historyChars: 0, compactAtChars: 0, lastCompaction: null },
  });
});

// ---------- skills ----------

function cleanSkill(p: any, partial = false): { name?: string; description?: string; body?: string } | string {
  const out: { name?: string; description?: string; body?: string } = {};
  if (p.name !== undefined || !partial) {
    const name = String(p.name ?? '').trim();
    if (!name) return 'Give the skill a name';
    out.name = name.slice(0, 80);
  }
  if (p.body !== undefined || !partial) {
    const body = String(p.body ?? '').trim();
    if (!body) return 'Write the steps for this skill';
    out.body = body.slice(0, 20_000);
  }
  if (p.description !== undefined) out.description = String(p.description).trim().slice(0, 300);
  return out;
}

configApi.get('/bots/:id/skills', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ skills: listSkills(b.id) }) : c.json({ error: 'not found' }, 404);
});

configApi.post('/bots/:id/skills', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const s = cleanSkill(await c.req.json().catch(() => ({})));
  if (typeof s === 'string') return c.json({ error: s }, 400);
  const id = newId('skl');
  db.prepare('INSERT INTO skills(id,bot_id,name,body,description,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(id, b.id, s.name, s.body, s.description ?? '', now(), now());
  return c.json({ skill: toSkill(db.prepare('SELECT * FROM skills WHERE id=?').get(id)) });
});

const ownSkill = (userId: string, id: string) =>
  db.prepare('SELECT s.* FROM skills s JOIN bots b ON b.id=s.bot_id WHERE s.id=? AND b.user_id=?').get(id, userId) as any;

configApi.patch('/skills/:id', async (c) => {
  const cur = ownSkill(c.get('user').id, c.req.param('id'));
  if (!cur) return c.json({ error: 'not found' }, 404);
  const s = cleanSkill(await c.req.json().catch(() => ({})), true);
  if (typeof s === 'string') return c.json({ error: s }, 400);
  db.prepare('UPDATE skills SET name=?, body=?, description=?, updated_at=? WHERE id=?').run(s.name ?? cur.name, s.body ?? cur.body, s.description ?? cur.description ?? '', now(), cur.id);
  return c.json({ skill: toSkill(db.prepare('SELECT * FROM skills WHERE id=?').get(cur.id)) });
});

configApi.delete('/skills/:id', (c) => {
  const cur = ownSkill(c.get('user').id, c.req.param('id'));
  if (!cur) return c.json({ error: 'not found' }, 404);
  db.prepare('DELETE FROM skills WHERE id=?').run(cur.id);
  return c.json({ ok: true });
});

// ---------- memory maintenance (now the agent's own job; kept so older clients get an answer) ----------

configApi.post('/bots/:id/memories/consolidate', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  return c.json({ added: [], skipped: 0, considered: 0 });
});

configApi.post('/bots/:id/compact', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  return c.json({ itemsBefore: 0, itemsAfter: 0, compacted: false });
});

// ---------- the agent behind a bot: model, sign-in, restart ----------

configApi.get('/bots/:id/engine', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  return c.json({ engine: await engineInfo(b.id) });
});

/**
 * Which models this bot's turns ask for: `model`/`provider` for production (routines, handoffs, rooms) and
 * `chatModel`/`chatProvider` for direct chat. Empty values go back to the default (the agent's own, or production for chat).
 */
configApi.patch('/bots/:id/engine', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  type EnginePatch = { provider?: string | null; model?: string | null; chatProvider?: string | null; chatModel?: string | null };
  const p = await c.req.json<EnginePatch>().catch(() => ({} as EnginePatch));
  const clean = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : null);
  const columns = { provider: 'provider', model: 'model', chatProvider: 'chat_provider', chatModel: 'chat_model' } as const;
  const sets = (Object.keys(columns) as (keyof typeof columns)[]).filter((k) => p[k] !== undefined);
  if (sets.length) {
    db.prepare(`UPDATE bots SET ${sets.map((k) => `${columns[k]}=?`).join(', ')}, updated_at=? WHERE id=?`)
      .run(...sets.map((k) => clean(p[k])), now(), b.id);
  }
  emitBot(b.id);
  return c.json({ engine: await engineInfo(b.id) });
});

configApi.post('/bots/:id/engine/restart', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  // The primary agent serves more than this app (its messaging runs through the same process), so it is never restarted from here.
  if (engineKind(b.id) !== 'managed') return c.json({ error: `${b.name} runs on the computer's own agent, which this app does not restart.` }, 409);
  try {
    await restartEngine(b.id);
    forgetEngineOptions(b.id);
    return c.json({ engine: await engineInfo(b.id) });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
  }
});

/** Stop the private screen Hermes runs for this agent, so its computer work comes back to the screen shown here. */
configApi.post('/bots/:id/engine/screen/stop', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  try {
    await stopOwnScreen(b.id);
    return c.json({ engine: await engineInfo(b.id) });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 409);
  }
});

/** The user gives the screen back after taking control; the bot is told on its next turn. */
configApi.post('/bots/:id/handback', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  db.prepare('UPDATE bots SET handback_at=? WHERE id=?').run(now(), b.id);
  await releaseScreen(user.id, b.id);
  return c.json({ ok: true });
});

function safeRel(p: string | undefined): string | null {
  const rel = (p ?? '').replace(/^\/+|\/+$/g, '');
  if (!rel) return '';
  if (rel.split('/').some((s) => !s || s === '.' || s === '..') || /[\0\n\r]/.test(rel)) return null;
  return rel;
}

configApi.get('/bots/:id/files', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const rel = safeRel(c.req.query('path'));
  if (rel === null) return c.json({ error: 'bad path' }, 400);
  try {
    await fsp.mkdir(libraryRoot(b.id), { recursive: true, mode: 0o700 });
    const dir = await libraryPath(b.id, rel);
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    const files: LibraryFile[] = [];
    for (const entry of entries) {
      if (!entry.isFile() && !entry.isDirectory()) continue;
      const info = await fsp.lstat(path.join(dir, entry.name));
      files.push({ name: entry.name, size: info.size, modifiedAt: info.mtimeMs, isDir: entry.isDirectory() });
    }
    files.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
    return c.json({ status: 'ok', path: rel, files });
  } catch {
    return c.json({ status: 'error', path: rel, files: [], error: 'Library folder unavailable.' });
  }
});

configApi.post('/bots/:id/files/download', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const { path } = await c.req.json<{ path: string }>().catch(() => ({ path: '' }));
  const rel = safeRel(path);
  if (!rel) return c.json({ error: 'bad path' }, 400);
  return c.json({ url: `/api/bots/${b.id}/files/raw?path=${encodeURIComponent(rel)}` });
});

configApi.get('/bots/:id/files/raw', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const rel = safeRel(c.req.query('path'));
  if (!rel) return c.json({ error: 'bad path' }, 400);
  let file: string;
  try {
    file = await libraryPath(b.id, rel);
    if (!fs.statSync(file).isFile()) throw new Error('Expected a file');
  } catch {
    return c.json({ error: 'not found' }, 404);
  }
  const name = rel.split('/').pop()!;
  return new Response(Readable.toWeb(fs.createReadStream(file)) as ReadableStream, {
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(fs.statSync(file).size),
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      'x-content-type-options': 'nosniff',
    },
  });
});

// ---------- Agent registration ----------

configApi.get('/bots/:id/agent', (c) => {
  const bot = ownBot(c.get('user').id, c.req.param('id'));
  if (!bot || bot.kind === 'room') return c.json({ error: 'not found' }, 404);
  c.header('Cache-Control', 'no-store');
  return c.json({ agent: remoteAgentSettings(bot) });
});

configApi.put('/bots/:id/agent', async (c) => {
  const input = await c.req.json().catch(() => null);
  const userId = c.get('user').id;
  const bot = ownBot(userId, c.req.param('id'));
  if (!bot || bot.kind === 'room') return c.json({ error: 'not found' }, 404);
  if (isSharingSecureInput(bot.id)) return c.json({ error: 'Wait for the secure input submission to finish.' }, 409);
  if (isBotBusy(bot.id)) return c.json({ error: 'Wait for the current turn to end.' }, 409);
  const error = saveRemoteAgent(bot.id, bot, input);
  if (error) return c.json({ error }, 400);
  forgetEngineOptions(bot.id);
  hub.emit(userId, { type: 'computer', state: computerState(userId) });
  return c.json({ agent: remoteAgentSettings(getBotRow(bot.id)) });
});

configApi.get('/bots/:id/agent/chrome', async (c) => {
  const bot = ownBot(c.get('user').id, c.req.param('id'));
  if (!bot || bot.kind === 'room') return c.json({ error: 'not found' }, 404);
  const url = chromeUrl(bot);
  if (!url) return c.json({ error: 'Set a Chrome DevTools port first.' }, 409);
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2500), redirect: 'error', headers: { host: 'localhost' } });
    const info = res.ok ? await res.json() : null;
    if (typeof info?.Browser === 'string' && typeof info?.webSocketDebuggerUrl === 'string') {
      return c.json({ browser: info.Browser });
    }
  } catch { /* Host is offline or unreachable. */ }
  return c.json({ error: 'Could not reach Chrome DevTools on the Agent.' }, 502);
});

configApi.get('/bots/:id/agent/mcp', (c) => {
  const bot = ownBot(c.get('user').id, c.req.param('id'));
  if (!bot || bot.kind === 'room') return c.json({ error: 'not found' }, 404);
  c.header('Cache-Control', 'no-store');
  const hq = {
    url: `${env.mcpBaseUrl}/mcp/${bot.id}`,
    headers: { Authorization: `Bearer ${mcpToken(bot.id)}` },
    timeout: 1800,
    connect_timeout: 30,
  };
  if (c.req.query('format') === 'yaml') {
    return c.text(YAML.stringify({ hq }).replace(/^(?=\S| )/gm, '  '));
  }
  return c.json({ hq });
});

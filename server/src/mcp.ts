import { Hono } from 'hono';
import { activePauseRevision, getBotRow } from './store.js';
import { mcpCaller } from './lib/mcp-auth.js';
import { claimToolRow, enqueueBotMessage, markSilent, noteToolOutcome, stageSecureInput, turnDepth } from './agent/loop.js';
import { toolMap, TOOLS, type ToolCtx } from './agent/tools.js';
import { SECURE_INPUT_TOOL } from './secure-input.js';
import { noticeReport } from './presence.js';

/**
 * The app's tools, served to the Hermes engines over MCP (streamable HTTP, JSON answers only).
 *
 *   POST /mcp/<botId>     one bot's engine; the bearer token is derived from the bot id
 *   POST /mcp/primary     the primary engine, whichever bot it is bound to (so that agent's config
 *                         can be written before the bot exists)
 *
 * Every call is stateless: the URL says which bot is calling.
 */

const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];
const PAUSED = 'This bot is paused.';

interface CallResult { content: { type: 'text'; text: string }[]; isError?: boolean }
const text = (t: string, isError = false): CallResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

async function callTool(botId: string | null, rawName: string, args: any): Promise<CallResult> {
  const bot = botId ? getBotRow(botId) : null;
  if (!botId || !bot) return text('The team app has no bot for this agent yet. Ask the user to open the app once, then try again.', true);
  if (bot.paused) return text(PAUSED, true);
  const userId: string = bot.user_id;
  const name = [...toolMap.keys()].find((k) => k.toLowerCase() === rawName.toLowerCase()) ?? rawName;
  if (name === SECURE_INPUT_TOOL) {
    const result = stageSecureInput(botId, args);
    return 'error' in result ? text(result.error, true) : text(JSON.stringify(result));
  }
  const rowSeq = await claimToolRow(botId, name);
  if (activePauseRevision(botId) !== bot.pause_revision) return text('This tool call was interrupted by a pause.', true);
  const ctx: ToolCtx = { userId, botId, enqueueBotMessage, depth: turnDepth(botId) };
  try {
    const own = toolMap.get(name);
    if (own?.impl) {
      const r = await own.impl(args, ctx);
      if (r.endTurn) markSilent(botId);
      noteToolOutcome(botId, rowSeq, { status: 'done', summary: r.summary });
      return text(r.output);
    }

    return text('Unknown Bot HQ tool.', true);
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    noteToolOutcome(botId, rowSeq, { status: 'error', summary: msg.slice(0, 200) });
    return text(`Tool error: ${msg}`, true);
  }
}

const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

/** Answer one JSON-RPC message; null for notifications (they get no answer). */
async function handle(msg: any, botId: string | null): Promise<object | null> {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    // A response to something we never asked; nothing to do with it.
    if (msg && typeof msg === 'object' && ('result' in msg || 'error' in msg)) return null;
    return rpcError(msg?.id, -32600, 'Invalid request');
  }
  const { id, method, params } = msg;
  if (id === undefined || id === null) return null;
  switch (method) {
    case 'initialize': {
      const asked = String(params?.protocolVersion ?? '');
      return {
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'hq', title: 'Team app', version: '1.0.0' },
          instructions: 'Tools of the team app: files for the user, tasks, routines, other agents on the team.',
        },
      };
    }
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      if (botId && getBotRow(botId)?.paused) return rpcError(id, -32002, PAUSED);
      return { jsonrpc: '2.0', id, result: { tools: TOOLS
        .map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters })) } };
    case 'tools/call': {
      const name = params?.name;
      if (typeof name !== 'string' || !name) return rpcError(id, -32602, 'Missing tool name');
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      return { jsonrpc: '2.0', id, result: await callTool(botId, name, args) };
    }
    case 'resources/list':
      return { jsonrpc: '2.0', id, result: { resources: [] } };
    case 'resources/templates/list':
      return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
    case 'prompts/list':
      return { jsonrpc: '2.0', id, result: { prompts: [] } };
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

export const mcpApi = new Hono();

mcpApi.post('/:bot', async (c) => {
  const who = mcpCaller(c.req.param('bot'), c.req.header('authorization'));
  if (!who) return c.json(rpcError(null, -32001, 'Unauthorized'), 401);
  let body: any;
  try { body = await c.req.json(); } catch { return c.json(rpcError(null, -32700, 'Parse error'), 400); }
  if (who.botId && getBotRow(who.botId)?.archived_at != null) return c.json(rpcError(null, -32002, 'This Bot is archived.'), 409);
  if (Array.isArray(body)) {
    const answers = (await Promise.all(body.map((m) => handle(m, who.botId)))).filter(Boolean);
    return answers.length ? c.json(answers) : c.body(null, 202);
  }
  const answer = await handle(body, who.botId);
  return answer ? c.json(answer) : c.body(null, 202);
});

/** The Agent's machine says whether its Hermes has a turn on, whoever started it (presence.ts). Three facts, never a word of it. */
mcpApi.post('/:bot/status', async (c) => {
  const botId = mcpCaller(c.req.param('bot'), c.req.header('authorization'))?.botId;
  const bot = botId ? getBotRow(botId) : null;
  if (!botId || !bot) return c.json({ error: 'unauthenticated' }, 401);
  const said = await c.req.json<{ state?: unknown; since?: unknown } | null>().catch(() => null);
  const state = said?.state;
  if (state !== null && state !== 'working' && state !== 'waiting') return c.json({ error: 'state must be working, waiting or null' }, 400);
  noticeReport(bot.user_id, botId, { state, since: typeof said?.since === 'number' && said.since <= Date.now() ? said.since : Date.now() });
  return c.body(null, 204);
});

// No server-to-client stream and no sessions to end.
mcpApi.all('/:bot', (c) => c.body(null, 405, { Allow: 'POST' }));

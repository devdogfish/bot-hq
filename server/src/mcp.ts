import { Hono } from 'hono';
import { activePauseRevision, getBotRow } from './store.js';
import { mcpCaller } from './lib/mcp-auth.js';
import { claimToolRow, enqueueBotMessage, markSilent, noteToolOutcome, personalTool, stageOwnerEmail, stageSecureInput, turnDepth } from './agent/loop.js';
import { toolMap, TOOLS, type ToolCtx } from './agent/tools.js';
import { OWNER_EMAIL_TOOL } from './agent/owner-email-policy.js';
import { ownerEmailRole } from './agent/owner-email.js';
import { isPersonalAssistant, personalAssistantPaired, personalToolList, PERSONAL_REPORT_TOOL, PERSONAL_TOOLS } from './agent/personal-assistant.js';
import { JOBS_MONITOR_TOOL, jobsMonitorCommand } from './jobs-monitor.js';
import { SECURE_INPUT_TOOL } from './secure-input.js';
import { REACT_TOOL, REACT_TOOL_DESCRIPTION, REACT_TOOL_PARAMETERS, reactToMessage } from './agent/reactions.js';

/** James gets his personal tools plus tapbacks, which only ever touch his own private chat with the Owner. */
const PERSONAL_REACT_TOOL = { name: REACT_TOOL, description: REACT_TOOL_DESCRIPTION, inputSchema: REACT_TOOL_PARAMETERS };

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
  if (rawName === JOBS_MONITOR_TOOL) return text(JSON.stringify(jobsMonitorCommand(botId, args)));
  if (isPersonalAssistant(botId)) {
    if (rawName.toLowerCase() === PERSONAL_REPORT_TOOL.name) return reportToChiefOfStaff(botId, bot.user_id, args);
    if (rawName.toLowerCase() === REACT_TOOL) {
      if (!personalAssistantPaired(botId)) return text(JSON.stringify({ status: 'unavailable' }));
      const r = reactToMessage(botId, String(args?.reaction ?? ''), typeof args?.message_text === 'string' ? args.message_text : undefined);
      return r.ok ? text('Reaction set.') : text(`Tool error: ${r.error}`, true);
    }
    try {
      const tool = PERSONAL_TOOLS.find((tool) => tool.name === rawName);
      if (tool) return text(JSON.stringify(await personalTool(botId, tool.name, args)));
    } catch {
      return text(JSON.stringify({ status: 'unavailable' }));
    }
    return text('Unknown Personal Assistant tool.', true);
  }
  const userId: string = bot.user_id;
  const name = [...toolMap.keys()].find((k) => k.toLowerCase() === rawName.toLowerCase()) ?? rawName;
  if (name === OWNER_EMAIL_TOOL) return text(JSON.stringify(stageOwnerEmail(botId, args)));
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

/** The Chief of Staff's record, when one is configured (Quantself ADR 0083). */
function chiefOfStaff() {
  const id = process.env.HQ_CHIEF_OF_STAFF_BOT_ID;
  const row = id ? getBotRow(id) : undefined;
  return row && row.archived_at == null && row.kind !== 'room' ? row : undefined;
}

/** James's one way to message a Bot: back to Trevor, under his own name or first name. */
function reportToChiefOfStaff(botId: string, userId: string, args: any): CallResult {
  const target = chiefOfStaff();
  const asked = String(args?.bot_name ?? '').trim().toLowerCase();
  const message = String(args?.message ?? '').trim();
  if (!target || target.user_id !== userId) return text('You can only message Trevor, and he is not set up.', true);
  const name = String(target.name).toLowerCase();
  if (asked !== name && asked !== name.split(/\s+/)[0]) return text(`You can only message ${target.name}.`, true);
  if (!message) return text('Write the message for Trevor.', true);
  const depth = turnDepth(botId);
  if (depth >= 3) return text('Too many hops between bots; answer the Owner directly instead.', true);
  if (!enqueueBotMessage(botId, target.id, message, depth + 1)) return text(`${target.name} can't take a message right now.`, true);
  return text(`Sent to ${target.name}. His reply will come back to you as a message.`);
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
      if (botId && isPersonalAssistant(botId)) {
        const report = chiefOfStaff() ? [PERSONAL_REPORT_TOOL] : [];
        return { jsonrpc: '2.0', id, result: { tools: personalAssistantPaired(botId) ? [...personalToolList(), PERSONAL_REACT_TOOL, ...report] : [] } };
      }
      return { jsonrpc: '2.0', id, result: { tools: TOOLS
        .filter((t) => t.name !== OWNER_EMAIL_TOOL || ownerEmailRole(botId))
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

// No server-to-client stream and no sessions to end.
mcpApi.all('/:bot', (c) => c.body(null, 405, { Allow: 'POST' }));

import { Hono } from 'hono';
import { z } from 'zod';
import { requireUser, sameOrigin, type AuthVars } from './lib/auth.js';
import { getBotRow } from './store.js';
import type { CallAccess } from './types.js';

/**
 * Voice calls (Quantself ADR 0173): one way to call an Agent, with a button here and one in Quantself. Quantself makes the
 * LiveKit room, sends the Agent there and hands out the token, so Bot HQ holds no LiveKit secret. Bot HQ writes nothing
 * about the call here: the Agent's call service opens the chat entry and delivers the transcript (meeting/routes.ts).
 *
 *   HQ_CALLS_URL   Quantself origin, e.g. https://qs.girke.dev
 *   HQ_CALLS_KEY   a Quantself API key that may only start and end calls with Agents
 */
export const callsApi = new Hono<AuthVars>();
// To the Agent, whoever holds the token is the Owner. So it goes only to the signed-in Owner's browser on this site,
// never to an Agent's bearer, and never into a log.
callsApi.use('*', sameOrigin, requireUser);

const TIMEOUT_MS = 10_000;
const callAccess = z.object({ id: z.string(), url: z.string(), token: z.string(), agent: z.string() });
/** Quantself knows an Agent by its first name in lowercase: "Trevor" is `trevor`. */
const agentId = (name: string) => name.normalize('NFKC').trim().split(/\s+/)[0].toLowerCase();

async function quantself(path: string, body: unknown): Promise<Response | null> {
  const { HQ_CALLS_URL: origin, HQ_CALLS_KEY: key } = process.env;
  if (!origin || !key) return null;
  return fetch(new URL(`/api/v1/agent-calls${path}`, origin), {
    method: 'POST',
    redirect: 'error',
    headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch(() => new Response(null, { status: 503 }));
}

type Refusal = { error: string; status: 404 | 409 | 502 | 503 };

/** Whoever gets the answer is the Owner to the Agent. */
export async function startCall(bot: { name: string; kind: string; paused: boolean; archived_at: number | null }): Promise<CallAccess | Refusal> {
  if (bot.archived_at != null || bot.paused || bot.kind === 'room') return { error: `${bot.name} can’t take calls right now.`, status: 409 };
  const response = await quantself('', { agent: agentId(bot.name) });
  if (!response) return { error: 'Calls are not set up.', status: 503 };
  if (!response.ok) {
    const { message } = await response.json().catch(() => ({})) as { message?: string };
    console.warn('[calls] Quantself refused a call:', response.status, message ?? '');
    if (response.status === 404) return { error: `${bot.name} doesn’t take calls.`, status: 404 };
    if (response.status === 409) return { error: message ?? `${bot.name} is already being called.`, status: 409 };
    return { error: 'The call service did not answer. Try again.', status: 503 };
  }
  const call = callAccess.safeParse(await response.json().catch(() => null));
  return call.success ? call.data : { error: 'The call service gave an unexpected answer.', status: 502 };
}

/** Ends the call for both sides (Quantself deletes the room) and hands on how it went. Again, or late: nothing. */
export async function endCall(id: string, report: unknown): Promise<boolean> {
  const response = await quantself(`/${id}/end`, report);
  if (!response?.ok) console.warn('[calls] Quantself did not end a call:', response?.status ?? 'not set up');
  return !!response?.ok;
}

callsApi.post('/', async (c) => {
  c.header('Cache-Control', 'no-store');
  const body = await c.req.json<{ botId?: unknown } | null>().catch(() => null);
  const bot = typeof body?.botId === 'string' ? getBotRow(body.botId) : null;
  if (!bot || bot.user_id !== c.get('user').id) return c.json({ error: 'not found' }, 404);
  const call = await startCall(bot);
  return 'error' in call ? c.json({ error: call.error }, call.status) : c.json(call);
});

callsApi.post('/:id/end', async (c) => {
  const id = c.req.param('id');
  if (!/^voice-[0-9a-f-]{36}$/.test(id)) return c.json({ error: 'not found' }, 404);
  return await endCall(id, await c.req.json().catch(() => ({}))) ? c.json({ ok: true }) : c.json({ error: 'Could not end the call.' }, 502);
});

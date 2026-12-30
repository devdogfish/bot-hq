import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import { botFromMcpBearer, mcpCaller } from '../lib/mcp-auth.js';
import { getBotRow } from '../store.js';
import { beginCall, finishMeeting, handOff, ownCall, voiceInstructions } from '../voice/index.js';
import { settingsOf } from '../voice/settings.js';
import { MEETING_BRIDGE_TOOLS, MEETING_TOOLS } from '../voice/tools.js';
import { waitLanded } from './landed.js';
import { PROVIDERS, providerOf, voiceOf } from '../voice/providers.js';

interface MeetingBot {
  id: string;
  user_id: string;
  name: string;
  kind: string;
  generation: number;
  paused: boolean;
  archived_at: number | null;
  voice?: string;
  voice_provider?: string;
  voice_model?: string | null;
  voice_saved?: string;
  voice_language?: string;
  voice_speed?: number;
}

/** Writes down what is said in a meeting for a voice that must not hear it. */
const EARS = PROVIDERS.find((p) => p.meetings)!;
const callRequest = z.object({ call_id: z.string().regex(/^call_[\w-]{12}$/) });
const secretRequest = callRequest.extend({ ears: z.boolean().optional() });
const turn = z.object({
  speaker: z.string().trim().min(1).max(256),
  text: z.string().max(16_000),
  at: z.number().nonnegative(),
});
const toolRequest = callRequest.extend({
  name: z.string().min(1).max(64),
  arguments: z.record(z.string(), z.unknown()),
  /** The caller vouches that the Owner asked for it. */
  host: z.boolean().optional(),
});
/** Of the sound both ways, at every provider. */
const SAMPLE_RATE = 24_000;
const GUEST_HANDOFF_REFUSED = 'Not handed off: only the meeting host can give you work. Tell the speaker kindly that the host can ask you for it. Do not retry.';
const endRequest = callRequest.extend({ transcript: z.array(turn).max(10_000) });

function meetingCall(bot: MeetingBot, id: string) {
  const call = ownCall(bot.user_id, bot.id, id);
  return call?.generation === bot.generation ? call : undefined;
}

type MeetingEnv = { Variables: { bot: MeetingBot; body: unknown } };
export const meetingApi = new Hono<MeetingEnv>();

function authenticatedAs(botId: string, bearer: string | undefined) {
  return mcpCaller(botId, bearer)?.botId === botId || mcpCaller('primary', bearer)?.botId === botId;
}

function meetingRequest(maxSize: number, perMinute: number) {
  const windows = new Map<string, { count: number; until: number }>();
  setInterval(() => {
    const now = Date.now();
    for (const [id, window] of windows) if (window.until <= now) windows.delete(id);
  }, 60_000).unref();

  const authenticate = createMiddleware<MeetingEnv>(async (c, next) => {
    const botId = botFromMcpBearer(c.req.header('authorization'));
    const bot = botId ? getBotRow(botId) as MeetingBot | undefined : undefined;
    if (!bot) return c.json({ error: 'unauthenticated' }, 401);
    const now = Date.now();
    const previous = windows.get(bot.id);
    const window = previous && previous.until > now ? previous : { count: 0, until: now + 60_000 };
    if (window.count >= perMinute) {
      return c.json({ error: 'Too many meeting requests' }, 429, { 'Retry-After': String(Math.ceil((window.until - now) / 1000)) });
    }
    window.count++;
    windows.set(bot.id, window);
    c.set('bot', bot);
    await next();
  });

  const parse = createMiddleware<MeetingEnv>(async (c, next) => {
    const body = await c.req.json().catch(() => null);
    const { id } = c.get('bot');
    // Reading the body yields. Resolve the bot again in case primary was reassigned.
    if (!authenticatedAs(id, c.req.header('authorization'))) return c.json({ error: 'unauthenticated' }, 401);
    c.set('bot', getBotRow(id));
    c.set('body', body);
    await next();
  });

  return [authenticate, bodyLimit({ maxSize, onError: (c) => c.json({ error: 'Meeting request too large' }, 413) }), parse] as const;
}

meetingApi.post('/session', ...meetingRequest(16 * 1024, 6), async (c) => {
  // "call": the Owner alone with the Agent, whose transcript it follows up on. Anything else counts as a meeting.
  const kind = (c.get('body') as { kind?: unknown } | null)?.kind === 'call' ? 'call' : undefined;
  const bot = c.get('bot');
  if (bot.archived_at != null || bot.paused || bot.kind === 'room') return c.json({ error: 'Bot unavailable' }, 409);
  // `silent`: the Agent's call service keeps any voice silent until it is asked. A voice that would speak by itself then hears
  // nothing of the meeting, so it needs ears beside it: a voice that only writes down what the Owner says.
  const silent = (c.get('body') as { silent?: unknown } | null)?.silent === true;
  const { provider, voice, model } = voiceOf(bot, kind !== 'call' && !silent);
  const ears = kind !== 'call' && !provider.meetings ? EARS : undefined;
  const missing = [provider, ears].find((p) => p && !p.available);
  if (missing) return c.json({ error: missing.unavailableMessage }, 503);
  const [secret, earsSecret] = await Promise.all([provider.secret(), ears?.secret()]);
  if (!secret || (ears && !earsSecret)) return c.json({ error: 'Could not start a meeting session' }, 502);

  // In particular, /mcp/primary can be rebound while the secret is being minted.
  if (!authenticatedAs(bot.id, c.req.header('authorization'))) return c.json({ error: 'unauthenticated' }, 401);
  const current = getBotRow(bot.id) as MeetingBot | undefined;
  if (!current || current.archived_at != null || current.paused || current.generation !== bot.generation) {
    return c.json({ error: 'Bot unavailable' }, 409);
  }

  const designed = provider.designed?.(voice);
  return c.json({
    call_id: beginCall(current, provider.id, kind),
    provider: provider.id,
    client_secret: secret.clientSecret,
    ws_url: provider.websocketUrl(model),
    model,
    voice: designed ? { id: voice } : voice,
    instructions: voiceInstructions(bot.user_id, bot, settingsOf(bot).language, kind === 'call')
      + (designed ? `\n\n# How your voice sounds (not which language you speak)\n${designed}` : ''),
    tools: MEETING_TOOLS,
    sample_rate: SAMPLE_RATE,
    ...(ears && earsSecret && { ears: { client_secret: earsSecret.clientSecret, ws_url: ears.websocketUrl(ears.models[0]), model: ears.models[0] } }),
  }, 200, { 'Cache-Control': 'no-store' });
});

// A secret opens a voice connection for 5 minutes only. A call whose connection drops later asks here for a new one:
// asking /session again would open a second call in the Bot's chat.
meetingApi.post('/secret', ...meetingRequest(2 * 1024, 12), async (c) => {
  const request = secretRequest.safeParse(c.get('body'));
  if (!request.success) return c.json({ error: 'Invalid secret request' }, 400);
  const bot = c.get('bot');
  const call = meetingCall(bot, request.data.call_id);
  if (!call) return c.json({ error: 'Call not found' }, 404);
  if (bot.archived_at != null) return c.json({ error: 'Bot unavailable' }, 409);
  const secret = await (request.data.ears ? EARS : providerOf(call.provider)!).secret();
  if (!secret) return c.json({ error: 'Could not get a voice secret' }, 502);
  // The call can end, and /mcp/primary can be rebound, while the secret is being minted.
  if (!authenticatedAs(bot.id, c.req.header('authorization'))) return c.json({ error: 'unauthenticated' }, 401);
  if (!meetingCall(getBotRow(bot.id) as MeetingBot, call.id)) return c.json({ error: 'Call not found' }, 404);
  call.lastActivityAt = Date.now();
  return c.json({ client_secret: secret.clientSecret, expires_at: secret.expiresAt }, 200, { 'Cache-Control': 'no-store' });
});

meetingApi.post('/tool', ...meetingRequest(16 * 1024, 12), (c) => {
  const request = toolRequest.safeParse(c.get('body'));
  if (!request.success) return c.json({ error: 'Invalid tool request' }, 400);
  const { call_id, name, arguments: args, host } = request.data;
  const bot = c.get('bot');
  const call = meetingCall(bot, call_id);
  if (!call) return c.json({ error: 'Call not found' }, 404);
  if (bot.archived_at != null) return c.json({ error: 'Bot unavailable' }, 409);
  if (!MEETING_TOOLS.some((tool) => tool.name === name)) return c.json({ error: 'Tool unavailable in meetings' }, 403);
  if (MEETING_BRIDGE_TOOLS.has(name)) return c.json({ error: 'The meeting bridge handles this tool' }, 400);
  call.lastActivityAt = Date.now();
  // Nobody but the Owner gives the Agent work. The caller has to say so, or it is refused.
  if (host !== true) return c.json({ output: GUEST_HANDOFF_REFUSED });
  return c.json(handOff(bot, args, call));
});

// Finished work the Agent started from this meeting, for its voice to report. With `wait` the request is held until a
// note lands (up to 25 s), so a result reaches the call the moment it exists instead of on the bridge's next poll.
const updatesRequest = callRequest.extend({ wait: z.number().min(0).max(25).optional() });
meetingApi.post('/updates', ...meetingRequest(2 * 1024, 40), async (c) => {
  const request = updatesRequest.safeParse(c.get('body'));
  if (!request.success) return c.json({ error: 'Invalid updates request' }, 400);
  const call = meetingCall(c.get('bot'), request.data.call_id);
  if (!call) return c.json({ error: 'Call not found' }, 404);
  call.lastActivityAt = Date.now();
  return c.json({ notes: await waitLanded(call.id, (request.data.wait ?? 0) * 1000) });
});

meetingApi.post('/end', ...meetingRequest(2 * 1024 * 1024, 12), (c) => {
  const request = endRequest.safeParse(c.get('body'));
  if (!request.success) return c.json({ error: 'Invalid end request' }, 400);
  const { call_id, transcript } = request.data;
  const bot = c.get('bot');
  const agentName = bot.name.normalize('NFKC').trim().toLowerCase();
  const lines = transcript.map((turn) => ({
    ...turn,
    role: turn.speaker.normalize('NFKC').toLowerCase() === agentName ? 'assistant' as const : 'user' as const,
  }));
  const seq = finishMeeting(bot, call_id, lines);
  return seq === null ? c.json({ error: 'Call not found' }, 404) : c.json({ ok: true, seq });
});

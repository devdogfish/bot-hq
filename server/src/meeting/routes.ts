import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import { env } from '../env.js';
import { botFromMcpBearer, mcpCaller } from '../lib/mcp-auth.js';
import { getBotRow } from '../store.js';
import { beginCall, finishMeeting, ownCall, relayVoiceTool, voiceInstructions } from '../voice/index.js';
import { settingsOf } from '../voice/settings.js';
import { MEETING_BRIDGE_TOOLS, MEETING_TOOLS } from '../voice/tools.js';
import { waitLanded } from './landed.js';
import { DEFAULT_VOICE, mintXaiSecret, startXaiSession, xaiProvider } from '../voice/xai.js';
import { decideTurn } from './gate.js';

interface MeetingBot {
  id: string;
  user_id: string;
  name: string;
  kind: string;
  generation: number;
  paused: boolean;
  archived_at: number | null;
  voice?: string;
  voice_language?: string;
  voice_speed?: number;
}

const sessionRequest = z.object({
  url: z.url({ protocol: /^https?$/ }).max(8192),
  platform: z.enum(['jitsi', 'google_meet', 'meet', 'zoom']),
});
const callRequest = z.object({ call_id: z.string().regex(/^call_[\w-]{12}$/) });
const turn = z.object({
  speaker: z.string().trim().min(1).max(256),
  text: z.string().max(16_000),
  at: z.number().nonnegative(),
  /** True only when the meeting platform reports the speaker as the signed-in host (Jitsi moderator). */
  host: z.boolean().optional(),
});
const gateRequest = callRequest.extend({
  transcript: z.array(turn).max(24),
  last_agent_turn_at: z.number().nonnegative().nullable(),
  /** People in the call besides this Agent, when the platform reports it. */
  others: z.number().int().nonnegative().max(1000).optional(),
});
const toolRequest = callRequest.extend({
  name: z.string().min(1).max(64),
  arguments: z.record(z.string(), z.unknown()),
  /** One-to-one calls: the bridge reports whether the person on the call is the verified host. */
  host: z.boolean().optional(),
});
const GUEST_HANDOFF_REFUSED = 'Not handed off: only the meeting host can give you work. Tell the speaker kindly that the host can ask you for it. Do not retry.';
const endRequest = callRequest.extend({ transcript: z.array(turn).max(10_000) });

function meetingCall(bot: MeetingBot, id: string) {
  const call = ownCall(bot.user_id, bot.id, id);
  return call?.mode === 'meeting' && call.generation === bot.generation ? call : undefined;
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
  const request = sessionRequest.safeParse(c.get('body'));
  if (!request.success) return c.json({ error: 'Invalid meeting URL or platform' }, 400);
  const bot = c.get('bot');
  if (bot.archived_at != null || bot.paused || bot.kind === 'room') return c.json({ error: 'Bot unavailable' }, 409);
  if (!xaiProvider.available) return c.json({ error: xaiProvider.unavailableMessage }, 503);

  const settings = settingsOf(bot, DEFAULT_VOICE);
  const session = await startXaiSession({
    ...settings,
    instructions: () => voiceInstructions(bot.user_id, bot, settings.language, 'meeting'),
  }, 'meeting');
  if (!session) return c.json({ error: 'Could not start a meeting session' }, 502);

  // In particular, /mcp/primary can be rebound while the secret is being minted.
  if (!authenticatedAs(bot.id, c.req.header('authorization'))) return c.json({ error: 'unauthenticated' }, 401);
  const current = getBotRow(bot.id) as MeetingBot | undefined;
  if (!current || current.archived_at != null || current.paused || current.generation !== bot.generation) {
    return c.json({ error: 'Bot unavailable' }, 409);
  }

  return c.json({
    call_id: beginCall(current, 'meeting'),
    provider: 'xai',
    client_secret: session.clientSecret,
    ws_url: session.websocketUrl,
    model: session.model,
    voice: session.voice,
    instructions: session.instructions,
    tools: session.tools,
    sample_rate: session.sampleRate,
  }, 200, { 'Cache-Control': 'no-store' });
});

// A secret opens a voice connection for 5 minutes only. A call whose connection drops later asks here for a new one:
// asking /session again would open a second call in the Bot's chat.
meetingApi.post('/secret', ...meetingRequest(2 * 1024, 12), async (c) => {
  const request = callRequest.safeParse(c.get('body'));
  if (!request.success) return c.json({ error: 'Invalid secret request' }, 400);
  const bot = c.get('bot');
  const call = meetingCall(bot, request.data.call_id);
  if (!call) return c.json({ error: 'Call not found' }, 404);
  if (bot.archived_at != null) return c.json({ error: 'Bot unavailable' }, 409);
  if (!xaiProvider.available) return c.json({ error: xaiProvider.unavailableMessage }, 503);
  const secret = await mintXaiSecret();
  if (!secret) return c.json({ error: 'Could not get a voice secret' }, 502);
  // The call can end, and /mcp/primary can be rebound, while the secret is being minted.
  if (!authenticatedAs(bot.id, c.req.header('authorization'))) return c.json({ error: 'unauthenticated' }, 401);
  if (!meetingCall(getBotRow(bot.id) as MeetingBot, call.id)) return c.json({ error: 'Call not found' }, 404);
  call.lastActivityAt = Date.now();
  return c.json({ client_secret: secret.clientSecret, expires_at: secret.expiresAt }, 200, { 'Cache-Control': 'no-store' });
});

// Speech-to-text spells names freely: "Stacy" often comes back as "Stacey".
const NAME_ENDINGS: readonly (readonly [string, readonly string[]])[] = [
  ['ey', ['y', 'ie', 'i', 'ee']], ['ie', ['y', 'ey', 'i']], ['ee', ['y', 'ey', 'ie']], ['y', ['ey', 'ie', 'i', 'ee']], ['i', ['y', 'ey', 'ie']],
];

function spellingVariants(word: string): string[] {
  const lower = word.toLowerCase();
  const ending = NAME_ENDINGS.find(([end]) => lower.length > end.length + 2 && lower.endsWith(end));
  return ending ? ending[1].map((alt) => word.slice(0, -ending[0].length) + alt) : [];
}

export function meetingAliases(name: string): string[] {
  const full = name.normalize('NFKC').trim();
  const [first = '', ...rest] = full.split(/\s+/u);
  const aliases = new Set<string>();
  if (first && rest.length) aliases.add(first);
  for (const variant of spellingVariants(first)) {
    aliases.add(variant);
    if (rest.length) aliases.add([variant, ...rest].join(' '));
  }
  aliases.delete(full);
  return [...aliases];
}

meetingApi.post('/gate', ...meetingRequest(512 * 1024, 120), (c) => {
  const request = gateRequest.safeParse(c.get('body'));
  if (!request.success) return c.json({ error: 'Invalid gate request' }, 400);
  const { call_id, transcript, last_agent_turn_at, others } = request.data;
  const bot = c.get('bot');
  const call = meetingCall(bot, call_id);
  if (!call) return c.json({ error: 'Call not found' }, 404);

  // Work can be handed off only while the host holds the floor. Fail closed for guests and unknown roles.
  call.hostHasFloor = transcript.at(-1)?.host === true;
  if (bot.archived_at != null || bot.paused) return c.json({ decision: 'silent' });
  call.lastActivityAt = Date.now();
  const decision = decideTurn({
    agentName: bot.name,
    // People address "Stacy Ross" as "Stacy" in meetings.
    aliases: meetingAliases(bot.name),
    transcript,
    lastAgentTurnAt: last_agent_turn_at,
    mutedByRequest: call.mutedByRequest,
    ownerNames: env.meetingOwnerNames,
    oneToOne: others === 1,
  });
  if (typeof decision === 'object') {
    if (decision.action !== 'leave') call.mutedByRequest = decision.action === 'mute';
    return c.json({ decision: 'silent', action: decision.action });
  }
  // A classifier reading participant dialogue cannot grant the floor for an ambiguous turn.
  return c.json({ decision: decision === 'ask_llm' ? 'silent' : decision });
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
  // The bridge is the source of the host role either way: it marks gated turns, and in a one-to-one
  // call (where xAI replies without a gate round trip) it marks the tool call itself.
  if (name === 'send_task' && !call.hostHasFloor && host !== true) return c.json({ output: GUEST_HANDOFF_REFUSED });
  return c.json(relayVoiceTool(bot, name, args, call));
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

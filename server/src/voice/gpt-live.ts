import crypto from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { env } from '../env.js';
import type { VoiceOption } from '../types.js';
import type { VoiceProvider, VoiceSecret } from './providers.js';

/**
 * GPT-Live (OpenAI). Unlike xAI's and OpenAI's Realtime API it has no short-lived client secrets: a connection takes the
 * project's key (docs: api/docs/guides/voice-websockets, 2026-12). So the Agent's machine gets a ticket for one connection
 * to this server, which opens the one to OpenAI and passes every message on unread.
 */
const PATH = '/api/meeting/live/sessions';
const TICKET_MS = 5 * 60_000;
const HANDSHAKE_MS = 8_000;
const ALIVE_MS = 20_000;
const MAX_MESSAGE = 4 * 1024 * 1024;

const tickets = new Map<string, number>();

function newTicket(): VoiceSecret {
  const now = Date.now();
  for (const [ticket, until] of tickets) if (until <= now) tickets.delete(ticket);
  const clientSecret = crypto.randomBytes(32).toString('base64url');
  tickets.set(clientSecret, now + TICKET_MS);
  return { clientSecret, expiresAt: Math.floor((now + TICKET_MS) / 1000) };
}

/** A ticket is good for one try, also when OpenAI then refuses. */
function redeem(authorization: string | undefined) {
  const ticket = authorization?.match(/^Bearer (\S+)$/)?.[1] ?? '';
  const until = tickets.get(ticket) ?? 0;
  tickets.delete(ticket);
  return until > Date.now();
}

function refuse(socket: Duplex, status: string) {
  if (!socket.destroyed) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** Codes such as 1006 only describe a broken connection; none may be sent. */
const closeCode = (code: number) => (code === 1000 || (code >= 3000 && code <= 4999) ? code : 1011);

function pipe(from: WebSocket, to: WebSocket) {
  from.on('message', (data, isBinary) => { if (to.readyState === WebSocket.OPEN) to.send(data, { binary: isBinary }); });
  from.on('close', (code) => to.close(closeCode(code)));
  from.on('error', () => to.terminate());
}

/** OpenAI bills an open session by the second, so a machine that vanished must not keep one. */
function endWhenGone(client: WebSocket) {
  let alive = true;
  client.on('pong', () => { alive = true; });
  const timer = setInterval(() => {
    if (!alive) return client.terminate();
    alive = false;
    client.ping();
  }, ALIVE_MS);
  client.on('close', () => clearInterval(timer));
}

export function attachLiveRelay(server: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE });
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (req.url !== PATH) return; // not ours
    if (!env.openaiKey || !redeem(req.headers.authorization)) return refuse(socket, '401 Unauthorized');
    socket.on('error', () => socket.destroy());
    const upstream = new WebSocket(env.openaiLiveUrl, {
      headers: { Authorization: `Bearer ${env.openaiKey}` }, handshakeTimeout: HANDSHAKE_MS, maxPayload: MAX_MESSAGE,
    });
    const gone = () => upstream.terminate();
    const failed = (error: Error) => {
      console.warn('[voice] GPT-Live refused a connection:', error.message);
      refuse(socket, '502 Bad Gateway');
    };
    socket.once('close', gone);
    upstream.once('error', failed);
    upstream.once('open', () => {
      socket.off('close', gone);
      upstream.off('error', failed);
      wss.handleUpgrade(req, socket, head, (client) => {
        pipe(client, upstream);
        pipe(upstream, client);
        endWhenGone(client);
      });
    });
  });
}

/**
 * Voices designed from a description in the account of HQ_GPT_LIVE_KEY (docs: api/docs/guides/custom-voices, 2026-12). A session
 * takes them as an object, and with their description in the instructions. To add one: its id, a name and that same description.
 */
/** The Don: Trevor's. */
export const DON = 'voice_6b345d1ecfe0819193ce062a98136caa';
const DESIGNED = [{
  id: DON, name: 'The Don', gender: 'male',
  about: 'An old, dangerous, very powerful man who never needs to shout. Very low, quiet, dark, velvety and slightly hoarse voice, long pauses, every word weighed. Neutral American accent. Calm menace and dry humour. Man, about 65 years old, adult. Recorded close, dry room, clean. He speaks English.',
}];

// OpenAI's list has no endpoint (docs: api/docs/guides/live-conversations#voice-options, 2026-12).
const VOICES: VoiceOption[] = ([
  ['gleam', 'Gleam', 'American', 'f'], ['meridian', 'Meridian', 'American', 'm'], ['halo', 'Halo', 'British', 'f'],
  ['vesper', 'Vesper', 'British', 'm'], ['willow', 'Willow', 'Irish', 'f'], ['stone', 'Stone', 'Irish', 'm'],
  ['pearl', 'Pearl', 'Australian', 'f'], ['quartz', 'Quartz', 'Australian', 'f'], ['ripple', 'Ripple', 'Australian', 'm'],
  ['delta', 'Delta', 'Southern US', 'f'], ['cinder', 'Cinder', 'Southern US', 'm'], ['aabha', 'Aabha', 'Indian', 'f'],
  ['beacon', 'Beacon', 'Filipino', 'm'], ['nuri', 'Nuri', 'German', 'f'], ['juni', 'Juni', 'German', 'f'],
  ['flitz', 'Flitz', 'German', 'm'], ['yomna', 'Yomna', 'Arabic', 'f'], ['nader', 'Nader', 'Arabic', 'm'],
  ['bossa', 'Bossa', 'Brazilian', 'f'], ['tempo', 'Tempo', 'Brazilian', 'm'], ['calandria', 'Calandria', 'Argentine', 'f'],
  ['compas', 'Compás', 'Argentine', 'm'], ['hornero', 'Hornero', 'Argentine', 'm'], ['luciernaga', 'Luciérnaga', 'Mexican', 'f'],
  ['destello', 'Destello', 'Mexican', 'm'], ['senda', 'Senda', 'Spain', 'f'], ['lino', 'Lino', 'Spain', 'm'],
  ['brise', 'Brise', 'French', 'f'], ['sillage', 'Sillage', 'French', 'm'], ['nira', 'Nira', 'Hindi', 'f'],
  ['harema', 'Harema', 'Japanese', 'f'], ['shida', 'Shida', 'Japanese', 'm'], ['noeul', 'Noeul', 'Korean', 'f'],
  ['sandeul', 'Sandeul', 'Korean', 'm'], ['bailin', 'Bailin', 'Mandarin', 'f'], ['tanyang', 'Tanyang', 'Mandarin', 'm'],
  ['yaz', 'Yaz', 'Turkish', 'f'], ['orkun', 'Orkun', 'Turkish', 'm'],
] as const).map(([id, name, accent, g]) => ({ id, name: `${name} (${accent})`, gender: g === 'f' ? 'female' : 'male' }));

export const gptLiveProvider: VoiceProvider = {
  id: 'gpt-live',
  name: 'GPT-Live',
  get available() { return !!env.openaiKey; },
  unavailableMessage: 'Set HQ_GPT_LIVE_KEY to use GPT-Live.',
  defaultVoice: 'meridian',
  models: ['gpt-live-1.2', 'gpt-live-1.1'],
  // It decides itself when to speak, and nothing can switch that off.
  meetings: false,
  listVoices: async () => [...DESIGNED.map(({ about: _, ...voice }) => voice), ...VOICES],
  designed: (voice) => DESIGNED.find(({ id }) => id === voice)?.about,
  secret: async () => newTicket(),
  // The address the Agents reach this server at, beside the MCP endpoint.
  websocketUrl: () => env.mcpBaseUrl.replace(/^http/, 'ws') + PATH,
};

import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { db } from './db.js';
import { env } from './env.js';
import { hub } from './lib/hub.js';
import { LOOPBACK } from './lib/auth.js';
import { presenceOf } from './presence.js';
import { cannotTake, postOwnerMessage } from './routes.js';
import { getBotRow, listBots } from './store.js';
import type { RowBody, ServerEvent } from './types.js';

/**
 * What the office's page (https://office.girke.dev) may do here, and nothing else:
 * - GET /bots (devdogfish/office#35): of each Bot its name, whether it works or waits for the Owner, and since when.
 * - GET /trevor (devdogfish/office#26): the Owner's conversation with Trevor, and each change of it.
 * - POST /trevor: a message from the Owner to Trevor, the same as one typed in Bot HQ.
 *
 * With the Owner's own Tailscale login, which the front puts there and no caller can (lib/auth.ts), and only from the
 * office's address. It makes no session, so nothing else opens with it.
 */
const OFFICE = 'https://office.girke.dev';
const QUIET_MS = 20_000;
/** So much of the conversation the page gets when it opens. */
const LAST = 60;
const LONGEST = 8000;

export const officeApi = new Hono();

/** The Owner's id, when it is the Owner who asks from the office; the page may read the answer only then. */
function ownerAtOffice(c: Context): string | null {
  const isOwner = env.tailscaleOwnerLogin && LOOPBACK.has(env.host) && c.req.header('tailscale-user-login') === env.tailscaleOwnerLogin;
  if (!isOwner || c.req.header('origin') !== OFFICE) return null;
  const owner = db.prepare('SELECT id FROM users WHERE lower(email)=?').get(env.tailscaleOwnerEmail) as { id: string } | undefined;
  if (!owner) return null;
  c.header('Access-Control-Allow-Origin', OFFICE);
  c.header('Vary', 'Origin');
  return owner.id;
}
const nothing = (c: Context) => c.json({ error: 'not found' }, 404);

/** Tells what `news` has at first and after each event that `concerns` it; null: nothing new. */
function follow(c: Context, ownerId: string, concerns: (event: ServerEvent) => boolean, news: () => string | null) {
  return streamSSE(c, async (stream) => {
    let wake = () => {};
    let changed = true;
    let spokeAt = Date.now();
    const unsubscribe = hub.subscribe(ownerId, (event) => { if (concerns(event)) { changed = true; wake(); } });
    stream.onAbort(() => { unsubscribe(); wake(); });
    while (!stream.aborted) {
      if (changed) {
        changed = false;
        const data = news();
        if (data) { await stream.writeSSE({ data }); spokeAt = Date.now(); }
        if (changed) continue;
      }
      let timer: NodeJS.Timeout | undefined;
      const isEvent = await new Promise<boolean>((done) => { wake = () => done(true); timer = setTimeout(() => done(false), spokeAt + QUIET_MS - Date.now()); });
      clearTimeout(timer);
      // Once in a while also without news, so that a lost line is noticed on both sides.
      if (!isEvent && !stream.aborted) { await stream.writeSSE({ event: 'quiet', data: '' }); spokeAt = Date.now(); }
    }
    unsubscribe();
  });
}

officeApi.get('/bots', (c) => {
  const ownerId = ownerAtOffice(c);
  if (!ownerId) return nothing(c);
  let told = '';
  return follow(c, ownerId, ({ type }) => type === 'presence' || type === 'bot' || type === 'roster', () => {
    const now = JSON.stringify(listBots(ownerId).filter((bot) => bot.archivedAt === null && bot.kind !== 'room').map(({ id, name }) => {
      const { state, since } = presenceOf(id);
      return { name, state, since };
    }));
    if (now === told) return null;
    return (told = now);
  });
});

const trevorOf = (ownerId: string) => {
  const bot = listBots(ownerId).find(({ name, kind, archivedAt }) => name === 'Trevor' && kind === 'agent' && archivedAt === null);
  return bot ? getBotRow(bot.id) : null;
};

/**
 * One line of the conversation as the office gets it. Left out: what he did on the way (tools, files, events), what other
 * Bots and routines told him, and of an approval everything but its title. It can only be given in Bot HQ.
 * A line whose text is empty was taken back, as an approval is that no longer waits.
 */
function lineOf(seq: number, at: number, body: RowBody) {
  if (body.type === 'message' && (body.role === 'assistant' || !body.from || body.from.kind === 'voice')) {
    return { seq, at, by: body.role === 'user' ? 'owner' : 'trevor', text: body.text, ...(body.streaming ? { writing: true } : {}), ...(body.sentId ? { id: body.sentId } : {}) };
  }
  if (body.type === 'card' && body.card === 'question') return { seq, at, by: 'trevor', text: body.question, ...(body.status === 'pending' ? { choices: body.options } : {}) };
  if (body.type === 'card' && body.card === 'approval') return { seq, at, by: 'trevor', approval: true, text: body.status === 'pending' ? body.title : '' };
  // Why no answer came.
  if (body.type === 'notice' && body.tone === 'error') return { seq, at, by: 'bot-hq', text: body.text };
  return null;
}

officeApi.get('/trevor', (c) => {
  const ownerId = ownerAtOffice(c);
  const trevor = ownerId && trevorOf(ownerId);
  if (!trevor) return nothing(c);
  let generation: number | null = null;
  let revision = 0;
  let toldState: string | null | undefined;
  return follow(c, ownerId, (event) => (event.type === 'rows' || event.type === 'cleared') && event.botId === trevor.id
    || event.type === 'presence' && event.presence.botId === trevor.id, () => {
    const now = getBotRow(trevor.id);
    if (!now) return null;
    const isStart = now.generation !== generation;
    const rows = (isStart
      ? (db.prepare(`SELECT * FROM (SELECT seq, body, created_at FROM rows WHERE bot_id=? AND generation=? AND kind IN ('message','card','notice')
          ORDER BY seq DESC LIMIT 500) ORDER BY seq`).all(trevor.id, now.generation))
      : db.prepare('SELECT seq, body, created_at FROM rows WHERE bot_id=? AND generation=? AND updated_seq>? ORDER BY seq')
        .all(trevor.id, now.generation, revision)) as { seq: number; body: string; created_at: number }[];
    let lines = rows.map((row) => lineOf(row.seq, row.created_at, JSON.parse(row.body))).filter((line) => line !== null);
    if (isStart) lines = lines.filter(({ text }) => text.trim()).slice(-LAST);
    const { state } = presenceOf(trevor.id);
    [generation, revision] = [now.generation, now.rev];
    if (!isStart && !lines.length && state === toldState) return null;
    toldState = state;
    // `start`: this is the whole conversation, in place of what was told before.
    return JSON.stringify({ start: isStart, state, lines });
  });
});

/** A browser asks this before it lets a page send JSON to another site. */
officeApi.options('/trevor', (c) => {
  if (!ownerAtOffice(c)) return nothing(c);
  c.header('Access-Control-Allow-Methods', 'GET, POST');
  c.header('Access-Control-Allow-Headers', 'content-type');
  c.header('Access-Control-Max-Age', '600');
  return c.body(null, 204);
});

/** `id`: made by the page for each message. Sent again with the same one, it answers the same and Trevor hears nothing twice. */
officeApi.post('/trevor', async (c) => {
  const ownerId = ownerAtOffice(c);
  if (!ownerId) return nothing(c);
  // Any other type a page of another site could send without the browser asking first.
  if (c.req.header('content-type')?.toLowerCase() !== 'application/json') return c.json({ error: 'Send JSON.' }, 415);
  const body = await c.req.json<unknown>().catch(() => null);
  if (typeof body !== 'object' || body === null || Object.keys(body).sort().join() !== 'id,text') return c.json({ error: 'Send id and text, nothing else.' }, 400);
  const { id, text } = body as Record<string, unknown>;
  if (typeof id !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return c.json({ error: 'id must be a UUID.' }, 400);
  if (typeof text !== 'string' || !text.trim() || text.length > LONGEST) return c.json({ error: `The message must have 1 to ${LONGEST} characters.` }, 400);
  // From here to the saved row nothing waits, so two requests at once cannot both find nothing.
  const trevor = trevorOf(ownerId);
  if (!trevor) return nothing(c);
  const sent = db.prepare("SELECT seq, json_extract(body, '$.text') AS text FROM rows WHERE bot_id=? AND kind='message' AND json_extract(body, '$.sentId')=?")
    .get(trevor.id, id) as { seq: number; text: string } | undefined;
  if (sent) return sent.text === text.trim() ? c.json({ seq: sent.seq }) : c.json({ error: 'This id belongs to another message.' }, 409);
  const refusal = cannotTake(trevor);
  if (refusal) return c.json({ error: refusal }, 409);
  return c.json({ seq: postOwnerMessage(trevor, text.trim(), { sentId: id }).seq });
});

officeApi.all('/*', nothing);

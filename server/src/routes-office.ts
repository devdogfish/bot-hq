import fs from 'node:fs';
import { Readable } from 'node:stream';
import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { isApprovalChoice } from './agent/hermes-run.js';
import { resolveApproval } from './agent/loop.js';
import { endCall, startCall } from './calls.js';
import { db } from './db.js';
import { env } from './env.js';
import { hub } from './lib/hub.js';
import { LOOPBACK } from './lib/auth.js';
import { libraryName, libraryPath } from './library.js';
import { presenceOf } from './presence.js';
import { heardStatusBots } from './status-door.js';
import { cannotTake, postOwnerMessage } from './routes.js';
import { getBotRow, getRow, listBots } from './store.js';
import type { RowBody, ServerEvent } from './types.js';
import { announcementOf, release } from './voice/announcement.js';
import { CALL_TIMEOUT_MS, callsSince } from './voice/index.js';

/**
 * What the office's page (https://office.girke.dev) may do here, and nothing else:
 * - GET /bots (devdogfish/office#35): of each Bot its name, whether it works or waits for the Owner, and since when. One on
 *   somebody else's computer (status-door.ts) is only there while its computer tells.
 * - GET /trevor (devdogfish/office#26): the Owner's conversation with Trevor, and each change of it.
 * - POST /trevor: a message from the Owner to Trevor, the same as one typed in Bot HQ.
 * - POST /trevor/approval: the Owner's decision on something Trevor asked to be allowed, the same as on the card here.
 * - GET /trevor/file: one file that Trevor saved in this conversation.
 * - POST and DELETE /trevor/call (devdogfish/office#48): starts a call with Trevor, the same as the call button here, and ends it.
 * - POST /announcement: Trevor's words and voice for one release, which the page plays from its loudspeakers.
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
    }).concat(heardStatusBots(ownerId)));
    if (now === told) return null;
    return (told = now);
  });
});

const trevorOf = (ownerId: string) => {
  const bot = listBots(ownerId).find(({ name, kind, archivedAt }) => name === 'Trevor' && kind === 'agent' && archivedAt === null);
  return bot ? getBotRow(bot.id) : null;
};

/** The name of the file that a step saved. */
const savedFile = (body: RowBody) => (body.type === 'tool-call' && body.name === 'save_file' && body.status === 'done' && typeof body.args === 'object' && body.args !== null && 'filename' in body.args
  ? libraryName(body.args.filename) : null);

/**
 * One line of the conversation as the office gets it. Of a step it has what the list of steps here says, never what was
 * handed to the tool or a picture of the screen. Left out: events, and what other Bots and routines told him.
 * A line whose text is empty was taken back, as an approval is that no longer waits.
 */
function lineOf(seq: number, at: number, body: RowBody) {
  if (body.type === 'message' && (body.role === 'assistant' || !body.from || body.from.kind === 'voice')) {
    return { seq, at, by: body.role === 'user' ? 'owner' : 'trevor', text: body.text, ...(body.streaming ? { writing: true } : {}), ...(body.sentId ? { id: body.sentId } : {}) };
  }
  if (body.type === 'card' && body.card === 'question') return { seq, at, by: 'trevor', text: body.question, ...(body.status === 'pending' ? { choices: body.options } : {}) };
  if (body.type === 'card' && body.card === 'approval') {
    return { seq, at, by: 'trevor', approval: true, ...(body.status === 'pending' ? { text: body.title, asks: { id: body.approvalId, detail: body.detail, choices: body.choices ?? ['once', 'deny'] } } : { text: '' }) };
  }
  if (body.type === 'tool-call') {
    const file = savedFile(body);
    return { seq, at, by: 'step', text: body.label || body.name, status: body.status, ...(body.summary ? { summary: body.summary } : {}), ...(file ? { file } : {}) };
  }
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
    if (isStart) {
      lines = lines.filter(({ text }) => text.trim()).slice(-LAST);
      // The steps come with the messages they led to, and never in place of older messages.
      const steps = db.prepare("SELECT seq, body, created_at FROM rows WHERE bot_id=? AND generation=? AND kind='tool-call' AND seq>=? ORDER BY seq DESC LIMIT 500")
        .all(trevor.id, now.generation, lines[0]?.seq ?? 0) as { seq: number; body: string; created_at: number }[];
      lines = [...lines, ...steps.map((row) => lineOf(row.seq, row.created_at, JSON.parse(row.body))).filter((line) => line !== null)].sort((a, b) => a.seq - b.seq);
    }
    const { state } = presenceOf(trevor.id);
    [generation, revision] = [now.generation, now.rev];
    if (!isStart && !lines.length && state === toldState) return null;
    toldState = state;
    // `start`: this is the whole conversation, in place of what was told before.
    return JSON.stringify({ start: isStart, state, lines });
  });
});

/** A browser asks this before it lets a page send JSON to another site. */
const mayAsk = (methods: string) => (c: Context) => {
  if (!ownerAtOffice(c)) return nothing(c);
  c.header('Access-Control-Allow-Methods', methods);
  c.header('Access-Control-Allow-Headers', 'content-type');
  c.header('Access-Control-Max-Age', '600');
  return c.body(null, 204);
};
officeApi.options('/trevor', mayAsk('GET, POST'));
officeApi.options('/trevor/approval', mayAsk('POST'));
officeApi.options('/trevor/call', mayAsk('POST, DELETE'));
officeApi.options('/announcement', mayAsk('POST'));

/** The body, when it is JSON and has exactly these fields. Any other type a page of another site could send without the browser asking first. */
async function fieldsOf(c: Context, fields: string): Promise<Record<string, unknown> | Response> {
  if (c.req.header('content-type')?.toLowerCase() !== 'application/json') return c.json({ error: 'Send JSON.' }, 415);
  const body = await c.req.json<unknown>().catch(() => null);
  if (typeof body !== 'object' || body === null || Array.isArray(body) || Object.keys(body).sort().join() !== fields) {
    return c.json({ error: fields ? `Send ${fields.replaceAll(',', ', ')}, nothing else.` : 'Send {}, nothing else.' }, 400);
  }
  return body as Record<string, unknown>;
}

/** `id`: made by the page for each message. Sent again with the same one, it answers the same and Trevor hears nothing twice. */
officeApi.post('/trevor', async (c) => {
  const ownerId = ownerAtOffice(c);
  if (!ownerId) return nothing(c);
  const body = await fieldsOf(c, 'id,text');
  if (body instanceof Response) return body;
  const { id, text } = body;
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

/** Only one that Trevor asked for, and only a choice that he was offered. Decided already, it answers the same and changes nothing. */
officeApi.post('/trevor/approval', async (c) => {
  const ownerId = ownerAtOffice(c);
  if (!ownerId) return nothing(c);
  const body = await fieldsOf(c, 'decision,id');
  if (body instanceof Response) return body;
  const { id, decision } = body;
  if (typeof id !== 'string' || !isApprovalChoice(decision)) return c.json({ error: 'Say which approval, and what you decided.' }, 400);
  const trevor = trevorOf(ownerId);
  if (!trevor || !db.prepare('SELECT 1 FROM approvals WHERE id=? AND bot_id=?').get(id, trevor.id)) return nothing(c);
  const error = await resolveApproval(ownerId, id, decision);
  return error ? c.json({ error }, 409) : c.json({ ok: true });
});

/** Named by the step that saved it, so that nothing else in his Library can be asked for. */
officeApi.get('/trevor/file', async (c) => {
  const ownerId = ownerAtOffice(c);
  const trevor = ownerId && trevorOf(ownerId);
  const seq = c.req.query('seq') ?? '';
  if (!trevor || !/^\d{1,9}$/.test(seq)) return nothing(c);
  const row = getRow(trevor.id, Number(seq));
  const name = row && savedFile(row.body);
  if (!name) return nothing(c);
  try {
    const file = await libraryPath(trevor.id, name);
    const info = fs.statSync(file);
    if (!info.isFile()) return nothing(c);
    c.header('Content-Type', 'application/octet-stream');
    c.header('Content-Length', String(info.size));
    c.header('Content-Disposition', 'attachment');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Cache-Control', 'no-store');
    return c.body(Readable.toWeb(fs.createReadStream(file)) as ReadableStream);
  } catch {
    return nothing(c);
  }
});

/** The last call from the office. `id` is null while Quantself is asked for it. */
let last: { id: string | null; startedAt: number; endedAt: number | null; limit?: NodeJS.Timeout } | null = null;
/** After this Trevor has opened the call's entry here, or never came. */
const COMES_MS = 20_000;
const ms = z.number().int().min(0).max(24 * 3600_000);
/** The id, and how it went in the words of Quantself's call report: who ended it, and milliseconds since the press. */
const ending = z.object({
  id: z.string(),
  endedBy: z.enum(['owner', 'goodbye', 'owner_gone', 'failed', 'no_answer', 'agent_gone', 'room_closed', 'connection']),
  steps: z.object({ agentIn: ms, ended: ms }).partial().strict(),
}).strict();

function isOnACall(botId: string): boolean {
  if (last && last.endedAt === null && Date.now() - last.startedAt < COMES_MS) return true;
  // His entry of a call that the office has just ended closes some seconds later, with the transcript.
  return callsSince(botId).some((at) => !(last && last.endedAt !== null && at >= last.startedAt && at <= last.endedAt));
}

/** Answers with the way into this one call. A page that vanishes ends it, because Trevor leaves when the Owner is gone. */
officeApi.post('/trevor/call', async (c) => {
  const ownerId = ownerAtOffice(c);
  if (!ownerId) return nothing(c);
  c.header('Cache-Control', 'no-store');
  const body = await fieldsOf(c, '');
  if (body instanceof Response) return body;
  // From here to `last` nothing waits, so two requests at once cannot both start one.
  const trevor = trevorOf(ownerId);
  if (!trevor) return nothing(c);
  if (isOnACall(trevor.id)) return c.json({ error: 'Trevor is on a call already.' }, 409);
  clearTimeout(last?.limit);
  const mine: NonNullable<typeof last> = last = { id: null, startedAt: Date.now(), endedAt: null };
  const call = await startCall(trevor);
  if ('error' in call) {
    mine.endedAt = Date.now();
    return c.json({ error: call.error }, call.status);
  }
  mine.id = call.id;
  // Nobody hung up, and the page is still there.
  mine.limit = setTimeout(() => { mine.endedAt = Date.now(); void endCall(call.id, { endedBy: 'owner', steps: { agentIn: 0, ended: CALL_TIMEOUT_MS } }); }, CALL_TIMEOUT_MS).unref();
  return c.json(call);
});

/** Only the call that the office started. */
officeApi.delete('/trevor/call', async (c) => {
  if (!ownerAtOffice(c)) return nothing(c);
  const body = await fieldsOf(c, 'endedBy,id,steps');
  if (body instanceof Response) return body;
  const parsed = ending.safeParse(body);
  if (!parsed.success) return c.json({ error: 'Say how it ended.' }, 400);
  const { id, ...report } = parsed.data;
  const call = last;
  if (!call?.id || id !== call.id) return nothing(c);
  clearTimeout(call.limit);
  call.endedAt ??= Date.now();
  return await endCall(id, report) ? c.json({ ok: true }) : c.json({ error: 'Could not end the call.' }, 502);
});

/** The facts are the office's, which reads them from Ops; Bot HQ has no way there. Asked again for the same release, it answers the same. */
officeApi.post('/announcement', async (c) => {
  if (!ownerAtOffice(c)) return nothing(c);
  c.header('Cache-Control', 'no-store');
  const body = await fieldsOf(c, 'app,failedBefore,hour,id,live,since,titles,today');
  if (body instanceof Response) return body;
  const facts = release.safeParse(body);
  if (!facts.success) return c.json({ error: 'These are not the facts of a release.' }, 400);
  if (!env.openaiKey) return c.json({ error: 'GPT-Live is not set up.' }, 503);
  const made = await announcementOf(facts.data);
  return 'why' in made ? c.json({ error: 'No announcement for this one.', why: made.why }, 502) : c.json(made);
});

officeApi.all('/*', nothing);

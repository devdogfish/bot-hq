import crypto from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { db } from './db.js';
import { sha256 } from './lib/ids.js';
import { noticeReport, presenceOf, REPORT_LASTS_MS } from './presence.js';
import { hub } from './lib/hub.js';

/**
 * Bots on somebody else's computer, of which only the office shows whether they work (devdogfish/office#35). They are no Bots of
 * Bot HQ: a name and the hash of a key in a table of their own, so they have no chat, tools, approvals or place in any list here.
 *
 * `statusDoor` is the one thing of Bot HQ that the internet may reach (docs/status-door.md). It has a listener of its own
 * (index.ts), which knows this one route: a wrong setting in front of it cannot open anything else. A key says of its own Bot
 * "working" or not, and since when; the server's MCP tokens are worth nothing here, and the key nothing anywhere else.
 */
interface StatusBot { id: string; user_id: string; name: string; key_hash: string }

/** With nothing to do a machine says so every 30 seconds. After this long without a word nobody knows. */
export const IDLE_LASTS_MS = 90_000;
const LONGEST_TURN_MS = 24 * 3600_000;
const MINUTE = 60_000;
const PER_MINUTE = 90;

const heard = new Map<string, NodeJS.Timeout>();
const bots = () => db.prepare('SELECT id, user_id, name, key_hash FROM status_bots ORDER BY created_at').all() as StatusBot[];

/** Those that somebody tells about just now; of the others nobody knows, which is not the same as nothing to do. */
export const heardStatusBots = (userId: string) => bots().filter((bot) => bot.user_id === userId && heard.has(bot.id))
  .map(({ id, name }) => ({ name, state: presenceOf(id).state, since: presenceOf(id).since }));

function hear({ id, user_id }: StatusBot, state: 'working' | null, since: number) {
  noticeReport(user_id, id, { state, since });
  const tell = () => hub.emit(user_id, { type: 'presence', presence: presenceOf(id) });
  const isNew = !heard.has(id);
  clearTimeout(heard.get(id));
  heard.set(id, setTimeout(() => { heard.delete(id); tell(); }, state ? REPORT_LASTS_MS : IDLE_LASTS_MS).unref());
  if (isNew) tell();
}

/** Whether one more fits into this minute. Those without a key share one count, so they never use up that of a Bot. */
const counts = new Map<string, { from: number; n: number }>();
function fits(who: string) {
  const now = Date.now();
  const count = counts.get(who);
  if (!count || now - count.from >= MINUTE) { counts.set(who, { from: now, n: 1 }); return true; }
  return ++count.n <= PER_MINUTE;
}

function botOf(authorization: string | undefined): StatusBot | undefined {
  const key = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization ?? '')?.[1];
  if (!key) return undefined;
  const given = Buffer.from(sha256(key), 'hex');
  return bots().filter((bot) => crypto.timingSafeEqual(Buffer.from(bot.key_hash, 'hex'), given))[0];
}

const said = z.strictObject({ state: z.literal('working').nullable(), since: z.int().nonnegative() });

export const statusDoor = new Hono<{ Variables: { bot: StatusBot } }>();
statusDoor.post('/bot-status', async (c, next) => {
  const bot = botOf(c.req.header('authorization'));
  if (!fits(bot?.id ?? '')) return c.body(null, 429);
  if (!bot) return c.body(null, 401);
  c.set('bot', bot);
  await next();
}, bodyLimit({ maxSize: 128, onError: (c) => c.body(null, 413) }), async (c) => {
  const report = said.safeParse(await c.req.json().catch(() => null));
  if (!report.success) return c.body(null, 400);
  const now = Date.now();
  hear(c.get('bot'), report.data.state, Math.min(now, Math.max(now - LONGEST_TURN_MS, report.data.since)));
  return c.body(null, 204);
});
statusDoor.notFound((c) => c.body(null, 404));
statusDoor.onError((_, c) => c.body(null, 500));

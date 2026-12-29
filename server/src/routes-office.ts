import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { db } from './db.js';
import { env } from './env.js';
import { hub } from './lib/hub.js';
import { LOOPBACK } from './lib/auth.js';
import { presenceOf } from './presence.js';
import { listBots } from './store.js';

/**
 * The one thing the office's page (devdogfish/office#35) may read here: of each Bot its name, whether it works or waits for the
 * Owner, and since when. Never what is written. With the Owner's own Tailscale login, which the front puts there and no
 * caller can (lib/auth.ts), and only from the office's address. It makes no session, so nothing else opens with it.
 */
const OFFICE = 'https://office.girke.dev';
const QUIET_MS = 20_000;

export const officeApi = new Hono();

officeApi.get('/bots', (c) => {
  const isOwner = env.tailscaleOwnerLogin && LOOPBACK.has(env.host) && c.req.header('tailscale-user-login') === env.tailscaleOwnerLogin;
  const owner = isOwner && c.req.header('origin') === OFFICE
    ? db.prepare('SELECT id FROM users WHERE lower(email)=?').get(env.tailscaleOwnerEmail) as { id: string } | undefined : undefined;
  if (!owner) return c.json({ error: 'not found' }, 404);
  c.header('Access-Control-Allow-Origin', OFFICE);
  c.header('Vary', 'Origin');
  const bots = () => JSON.stringify(listBots(owner.id).filter((bot) => bot.archivedAt === null && bot.kind !== 'room').map(({ id, name }) => {
    const { state, since } = presenceOf(id);
    return { name, state, since };
  }));
  return streamSSE(c, async (stream) => {
    let wake = () => {};
    let changed = true;
    const unsubscribe = hub.subscribe(owner.id, ({ type }) => { if (type === 'presence' || type === 'bot' || type === 'roster') { changed = true; wake(); } });
    stream.onAbort(() => { unsubscribe(); wake(); });
    let told = '';
    while (!stream.aborted) {
      const now = changed ? bots() : told;
      changed = false;
      // Once in a while also without news, so that a lost line is noticed on both sides.
      await stream.writeSSE(now === told ? { event: 'quiet', data: '' } : { data: now });
      told = now;
      while (!stream.aborted && !changed) {
        let timer: NodeJS.Timeout | undefined;
        const isNews = await new Promise<boolean>((done) => { wake = () => done(true); timer = setTimeout(() => done(false), QUIET_MS); });
        clearTimeout(timer);
        if (!isNews || (changed && bots() !== told)) break;
        changed = false;
      }
    }
    unsubscribe();
  });
});
officeApi.all('/*', (c) => c.json({ error: 'not found' }, 404));

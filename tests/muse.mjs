import assert from 'node:assert/strict';
import { test } from 'node:test';

const { askMuse, museConfig, museThread, withLanguageNote } = await import('../server/dist/agent/muse-client.js');
const config = { origin: 'https://qs.example.test', key: 'test-muse-key' };
const channels = { channels: [{ key: 'telegram', museThreadId: null }, { key: 'instagram', museThreadId: 'MuseT1x' }] };

/** A fake Quantself: the Muse Thread, our reply, then Muse's answer arriving over a few polls. */
function quantself(polls) {
  const calls = [];
  let poll = 0;
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const path = new URL(url).pathname;
    if (path === '/api/v1/messages/channels') return Response.json(channels);
    if (path === '/api/v1/messages/replies') return Response.json({ thread: { messages: [{ id: 'Own1', direction: 'out', text: JSON.parse(init.body).text, sentAt: '2026-12-11T19:00:00Z', editedAt: null, deletedAt: null }] }, reply: { id: 'r1' } });
    if (path === '/api/v1/messages/threads/MuseT1x') return Response.json({ thread: { messages: polls[Math.min(poll++, polls.length - 1)] } });
    return new Response('{}', { status: 404 });
  };
  return { fetch, calls };
}
const own = { id: 'Own1', direction: 'out', text: 'Find a road bike', sentAt: '2026-12-11T19:00:00Z', editedAt: null, deletedAt: null };
const muse = (id, text, editedAt = null) => ({ id, direction: 'in', text, sentAt: '2026-12-11T19:00:30Z', editedAt, deletedAt: null });
const old = { id: 'Old1', direction: 'in', text: 'An earlier answer', sentAt: '2026-12-10T10:00:00Z', editedAt: null, deletedAt: null };
const clockFrom = () => { let t = 0; return { clock: () => t, sleep: async (ms) => { t += ms; } }; };

test('configuration needs both origin and key', () => {
  assert.equal(museConfig({}), null);
  assert.equal(museConfig({ HQ_MUSE_QUANTSELF_ORIGIN: 'https://qs.example.test/' }), null);
  assert.deepEqual(museConfig({ HQ_MUSE_QUANTSELF_ORIGIN: 'https://qs.example.test/', HQ_MUSE_QUANTSELF_KEY: 'k' }), { origin: 'https://qs.example.test', key: 'k' });
});

test('the Muse Thread is the one the Owner marked on a Channel, never matched by name', async () => {
  const q = quantself([]);
  assert.equal(await museThread(config, q.fetch), 'MuseT1x');
  assert.equal(q.calls[0].init.headers['x-api-key'], 'test-muse-key');
  const none = async () => Response.json({ channels: [{ key: 'instagram', museThreadId: null, label: 'Muse' }] });
  assert.equal(await museThread(config, none), null);
});

test("asks Muse in its Thread and returns its answer once it stops changing, ignoring older Messages", async () => {
  const q = quantself([
    [old, own],
    [old, own, muse('A1', 'Looking')],
    [old, own, muse('A1', 'Found 3 bikes under $300', 'e1')],
    [old, own, muse('A1', 'Found 3 bikes under $300', 'e1'), muse('A2', 'Want me to message a seller?')],
  ]);
  const { clock, sleep } = clockFrom();
  const result = await askMuse('Find a road bike', 'hq-muse-key-1', { config, fetch: q.fetch, clock, sleep, pollMs: 1000, quietMs: 3000, timeoutMs: 60_000 });
  assert.deepEqual(result, { threadId: 'MuseT1x', replies: ['Found 3 bikes under $300', 'Want me to message a seller?'] });
  const send = q.calls.find((c) => c.url.endsWith('/api/v1/messages/replies'));
  assert.deepEqual(JSON.parse(send.init.body), { threadId: 'MuseT1x', text: 'Find a road bike\n\nReply in English.' });
  assert.equal(send.init.headers['idempotency-key'], 'hq-muse-key-1');
});

test('no answer in time returns no replies; no Muse Thread or a refused send is an error', async () => {
  const q = quantself([[old, own]]);
  const { clock, sleep } = clockFrom();
  assert.deepEqual(await askMuse('Hello', 'k2', { config, fetch: q.fetch, clock, sleep, pollMs: 1000, quietMs: 3000, timeoutMs: 5000 }), { threadId: 'MuseT1x', replies: [] });

  const empty = async () => Response.json({ channels: [] });
  await assert.rejects(askMuse('Hello', 'k3', { config, fetch: empty }), /No Muse Thread is marked/);

  const capped = async (url) => new URL(url).pathname.endsWith('/channels') ? Response.json(channels)
    : Response.json({ error: 'api', message: 'Instagram hourly send cap reached (30 per hour on this Channel).' }, { status: 409 });
  await assert.rejects(askMuse('Hello', 'k4', { config, fetch: capped }), /hourly send cap/);
  await assert.rejects(askMuse('Hello', 'k5', { config: null }), /not configured/);
});

test('every question asks Muse to answer in English, once', () => {
  assert.equal(withLanguageNote('Find a bike'), 'Find a bike\n\nReply in English.');
  assert.equal(withLanguageNote('Reply in English: find a bike'), 'Reply in English: find a bike');
});

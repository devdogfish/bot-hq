// Offline, against the built server: whether a Bot works, wherever the Owner talks with it (devdogfish/office#35).
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { Hono } from 'hono';

Object.assign(process.env, { DB_PATH: ':memory:', SESSION_SECRET: 'presence-test', HQ_LOCAL_ENGINES: '0', APP_URL: 'https://bots.test' });
const { db } = await import('../server/dist/db.js');
const { api } = await import('../server/dist/routes.js');
const { mcpApi } = await import('../server/dist/mcp.js');
const { mcpToken } = await import('../server/dist/engine.js');
const { setLive } = await import('../server/dist/store.js');
const { hub } = await import('../server/dist/lib/hub.js');
const { initSubagents } = await import('../server/dist/agent/subagents.js');
const { presenceOf, REPORT_LASTS_MS } = await import('../server/dist/presence.js');
initSubagents();
db.exec(`
  INSERT INTO users (id, email, name, created_at) VALUES ('owner', 'owner@example.test', 'Jo', 0);
  INSERT INTO auth_sessions (token, user_id, created_at, expires_at) VALUES ('browser', 'owner', 0, 9999999999999);
  INSERT INTO bots (id, user_id, name, instructions, created_at, updated_at) VALUES ('trevor', 'owner', 'Trevor', '', 0, 0), ('stacy', 'owner', 'Stacy', '', 0, 0);
`);
const app = new Hono().route('/api', api).route('/mcp', mcpApi);
const say = async (body, bot = 'trevor', token = mcpToken(bot)) =>
  (await app.request(`/mcp/${bot}/status`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) })).status;
const events = [];
hub.subscribe('owner', (ev) => { if (ev.type === 'presence') events.push([ev.presence.botId, ev.presence.state]); });
const IDLE = { isRunning: false, activity: null, awaiting: null, startedAt: null };
test.beforeEach(async () => { setLive('trevor', IDLE); await say({ state: null }); events.length = 0; });

test('a turn elsewhere counts from its begin to its end, and says each change once', async () => {
  const since = Date.now() - 3000;
  assert.equal(await say({ state: 'working', since }), 204);
  assert.deepEqual(presenceOf('trevor'), { botId: 'trevor', state: 'working', since });
  await say({ state: 'working', since });
  await say({ state: 'waiting', since: since + 1000 });
  await say({ state: null });
  assert.deepEqual(events, [['trevor', 'working'], ['trevor', 'waiting'], ['trevor', null]]);
  assert.equal(presenceOf('stacy').state, null);
});

test('a machine that falls silent works no longer', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  await say({ state: 'working' });
  mock.timers.tick(REPORT_LASTS_MS - 1);
  assert.equal(presenceOf('trevor').state, 'working');
  await say({ state: 'working' });
  mock.timers.tick(REPORT_LASTS_MS - 1);
  assert.equal(presenceOf('trevor').state, 'working');
  mock.timers.tick(1);
  assert.equal(presenceOf('trevor').state, null);
  mock.timers.reset();
});

test('a turn of Bot HQ counts by itself, and goes on while the machine is still at it', async () => {
  setLive('trevor', { isRunning: true, startedAt: 5 });
  assert.deepEqual(presenceOf('trevor'), { botId: 'trevor', state: 'working', since: 5 });
  setLive('trevor', { awaiting: { reason: 'Hermes approval', since: 7 } });
  assert.deepEqual(presenceOf('trevor'), { botId: 'trevor', state: 'waiting', since: 7 });
  await say({ state: 'working', since: 5 });
  setLive('trevor', IDLE);
  assert.equal(presenceOf('trevor').state, 'working');
  await say({ state: null });
  assert.equal(presenceOf('trevor').state, null);
});

test('only the Bot itself reports, and only what is asked', async () => {
  assert.equal(await say({ state: 'working' }, 'trevor', mcpToken('stacy')), 401);
  assert.equal(await say({ state: 'asleep' }), 400);
  assert.equal(await say(null), 400);
  assert.deepEqual(events, []);
});

test('the list of Bots says it beside the turn of the chat', async () => {
  await say({ state: 'working', since: 9 });
  const { live, presence } = await (await app.request('/api/bots', { headers: { cookie: 'bothq_session=browser' } })).json();
  assert.equal(live.find((l) => l.botId === 'trevor').isRunning, false);
  assert.deepEqual(presence.find((p) => p.botId === 'trevor'), { botId: 'trevor', state: 'working', since: 9 });
});

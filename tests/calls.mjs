// Offline, against the built server, with a stand-in for Quantself's agent-calls operation.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';

Object.assign(process.env, {
  DB_PATH: ':memory:', SESSION_SECRET: 'calls-test', HQ_LOCAL_ENGINES: '0', APP_URL: 'https://bots.test',
  HQ_CALLS_URL: 'https://quantself.test', HQ_CALLS_KEY: 'calls-key',
});

const logged = [];
for (const level of ['log', 'info', 'warn', 'error']) console[level] = (...args) => logged.push(args.map(String).join(' '));
const asked = [];
let answer;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  asked.push({ url: request.url, key: request.headers.get('x-api-key'), body: await request.json() });
  return answer();
};
test.after(() => { globalThis.fetch = realFetch; });

const { db } = await import('../server/dist/db.js');
const { api } = await import('../server/dist/routes.js');
const { mcpToken } = await import('../server/dist/engine.js');
const { listRows } = await import('../server/dist/store.js');
db.exec(`
  INSERT INTO users (id, email, name, created_at) VALUES ('owner', 'owner@example.test', 'Jo', 0), ('other', 'other@example.test', 'Al', 0);
  INSERT INTO auth_sessions (token, user_id, created_at, expires_at) VALUES ('browser', 'owner', 0, 9999999999999);
  INSERT INTO bots (id, user_id, name, instructions, created_at, updated_at, paused)
  VALUES ('trevor', 'owner', 'Trevor Ross', '', 0, 0, 0), ('paused', 'owner', 'Stacy', '', 0, 0, 1), ('theirs', 'other', 'Sam', '', 0, 0, 0);
`);
const app = new Hono().route('/api', api);
const call = 'voice-0b0e0f4a-9f4c-4a6e-8a51-1d2f3c4b5a69';
async function post(path, body, cookie = 'bothq_session=browser', extra = {}) {
  const response = await app.request(`/api/calls${path}`, {
    method: 'POST', headers: { cookie, origin: 'https://bots.test', 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json(), headers: response.headers };
}
test.beforeEach(() => { asked.length = 0; });

test('a call starts through Quantself and the browser gets only what it needs to join', async () => {
  answer = () => Response.json({ id: call, url: 'wss://livekit.test', token: 'jwt', agent: 'bot-trevor', agentName: 'Trevor', extra: 'x' });
  const { status, body, headers } = await post('', { botId: 'trevor' });
  assert.equal(status, 200);
  assert.equal(headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(body, { id: call, url: 'wss://livekit.test', token: 'jwt', agent: 'bot-trevor' });
  assert.deepEqual(asked, [{ url: 'https://quantself.test/api/v1/agent-calls', key: 'calls-key', body: { agent: 'trevor' } }]);
  assert.equal(listRows('trevor').length, 0, 'the chat entry is the call service’s to write');
});

test('only the Owner’s own, available Bots can be called', async () => {
  assert.equal((await post('', { botId: 'trevor' }, '')).status, 401);
  assert.equal((await post('', { botId: 'theirs' })).status, 404);
  assert.equal((await post('', { botId: 'nobody' })).status, 404);
  assert.equal((await post('', null)).status, 404);
  assert.equal((await post('', { botId: 'paused' })).status, 409);
  assert.equal(asked.length, 0);
});

test('a refusal reaches the Owner in words, a broken service as such', async () => {
  answer = () => Response.json({ message: 'Quantself is already calling Trevor from another window or device.' }, { status: 409 });
  assert.match((await post('', { botId: 'trevor' })).body.error, /another window/);
  answer = () => Response.json({ message: 'internals' }, { status: 403 });
  assert.deepEqual((await post('', { botId: 'trevor' })).body, { error: 'The call service did not answer. Try again.' });
  answer = () => { throw new Error('offline'); };
  assert.equal((await post('', { botId: 'trevor' })).status, 503);
  answer = () => Response.json({ id: call });
  assert.equal((await post('', { botId: 'trevor' })).status, 502);
});

test('ending hands the report on, and only for a call id', async () => {
  answer = () => new Response(null, { status: 204 });
  const report = { endedBy: 'owner', steps: { asked: 3, ended: 900 } };
  assert.equal((await post(`/${call}/end`, report)).status, 200);
  assert.deepEqual(asked, [{ url: `https://quantself.test/api/v1/agent-calls/${call}/end`, key: 'calls-key', body: report }]);
  assert.equal((await post('/..%2F..%2Fme/end', report)).status, 404);
  assert.equal(asked.length, 1);
});

test('an Agent or a script never gets a call, and the token reaches no log', async () => {
  answer = () => Response.json({ id: call, url: 'wss://livekit.test', token: 'owner-token', agent: 'bot-trevor' });
  for (const path of ['', `/${call}/end`]) {
    for (const bot of ['trevor', 'primary']) {
      const authorization = `Bearer ${mcpToken(bot)}`;
      assert.equal((await post(path, { botId: 'trevor' }, '', { authorization })).status, 401);
    }
    assert.equal((await post(path, { botId: 'trevor' }, 'bothq_session=guessed')).status, 401);
    for (const origin of ['', 'https://elsewhere.test']) assert.equal((await post(path, { botId: 'trevor' }, undefined, { origin })).status, 403);
  }
  assert.equal(asked.length, 0, 'Quantself was not even asked');

  assert.equal((await post('', { botId: 'trevor' })).body.token, 'owner-token');
  answer = () => Response.json({ id: call, token: 'owner-token' });
  const broken = await post('', { botId: 'trevor' });
  assert.equal(broken.status, 502);
  assert.doesNotMatch(JSON.stringify(broken.body), /owner-token/);
  answer = () => Response.json({ message: 'no', token: 'owner-token' }, { status: 500 });
  await post('', { botId: 'trevor' });
  assert.ok(logged.some((line) => line.includes('[calls]')), 'the log is being watched');
  assert.doesNotMatch(logged.join('\n'), /owner-token|calls-key/);
});

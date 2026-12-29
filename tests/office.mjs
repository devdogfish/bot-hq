// Offline, against the built server: the office's page reads who works, and nothing else (devdogfish/office#35).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';

Object.assign(process.env, { DB_PATH: ':memory:', SESSION_SECRET: 'office-test', HQ_LOCAL_ENGINES: '0', HQ_HOST: '127.0.0.1',
  HQ_TAILSCALE_OWNER_LOGIN: 'owner@github', HQ_TAILSCALE_OWNER_EMAIL: 'owner@example.test' });
const { db } = await import('../server/dist/db.js');
const { initSubagents } = await import('../server/dist/agent/subagents.js');
const { officeApi } = await import('../server/dist/routes-office.js');
const { api } = await import('../server/dist/routes.js');
const { configApi } = await import('../server/dist/routes-config.js');
const { appendRow, setLive } = await import('../server/dist/store.js');
initSubagents();
db.exec(`
  INSERT INTO users (id, email, name, created_at) VALUES ('owner', 'owner@example.test', 'Jo', 0), ('other', 'other@example.test', 'Al', 0);
  INSERT INTO bots (id, user_id, name, instructions, created_at, updated_at, archived_at, hidden) VALUES
    ('t', 'owner', 'Trevor', 'private words', 1, 0, NULL, 0), ('s', 'owner', 'Stacy Ross', '', 2, 0, NULL, 0),
    ('gone', 'owner', 'Old', '', 3, 0, 5, 0), ('sub', 'owner', 'Sub', '', 4, 0, NULL, 1), ('theirs', 'other', 'Sam', '', 5, 0, NULL, 0);
`);
const app = new Hono().route('/api/office', officeApi).route('/api', api).route('/api', configApi);
const OFFICE = 'https://office.girke.dev', OWNER = { 'tailscale-user-login': 'owner@github', origin: OFFICE };
const ask = (headers, path = '/api/office/bots', method = 'GET') => app.request(path, { method, headers });

test('the Owner hears at once who works, and since when, but never what is written', async () => {
  const response = await ask(OWNER);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), OFFICE);
  assert.equal(response.headers.get('set-cookie'), null);
  const reader = response.body.getReader();
  const next = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).match(/^data: (.*)$/m)[1]);
  assert.deepEqual(await next(), [{ name: 'Trevor', state: null, since: null }, { name: 'Stacy Ross', state: null, since: null }]);
  appendRow('t', 'message', { type: 'message', role: 'user', text: 'a secret' });
  setLive('t', { isRunning: true, startedAt: 5, caption: 'Reading a secret', activity: { kind: 'thinking', since: 5 } });
  assert.deepEqual(await next(), [{ name: 'Trevor', state: 'working', since: 5 }, { name: 'Stacy Ross', state: null, since: null }]);
  setLive('t', { awaiting: { reason: 'a secret', since: 7 } });
  assert.deepEqual((await next())[0], { name: 'Trevor', state: 'waiting', since: 7 });
  setLive('t', { isRunning: false, awaiting: null, startedAt: null });
  assert.deepEqual((await next())[0], { name: 'Trevor', state: null, since: null });
  await reader.cancel();
});

test('another login, address or way of asking gets nothing', async () => {
  for (const headers of [{}, { origin: OFFICE }, { ...OWNER, 'tailscale-user-login': 'someone@github' }, { 'tailscale-user-login': 'owner@github' },
    { ...OWNER, origin: `${OFFICE}.evil.example` }, { ...OWNER, origin: 'null' }]) {
    const response = await ask(headers);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }
  assert.equal((await ask(OWNER, '/api/office/bots', 'POST')).status, 404);
});

test('the office reads nothing else of Bot HQ, and writes nothing', async () => {
  for (const [method, path] of [['GET', '/api/bots'], ['GET', '/api/events'], ['GET', '/api/bots/t/rows'], ['POST', '/api/bots/t/messages'], ['GET', '/api/office/rows'], ['OPTIONS', '/api/bots']]) {
    const response = await ask(OWNER, path, method);
    assert([401, 404].includes(response.status), `${method} ${path}: ${response.status}`);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }
});

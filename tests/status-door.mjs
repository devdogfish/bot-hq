// Offline, against the built server: the one route the internet may reach, and what its key is worth elsewhere (docs/status-door.md).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import { Hono } from 'hono';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'status-door-'));
Object.assign(process.env, { DB_PATH: path.join(dir, 'hq.db'), HQ_DATA_DIR: dir, SESSION_SECRET: 'door-test', HQ_LOCAL_ENGINES: '0', HQ_HOST: '127.0.0.1',
  HQ_TAILSCALE_OWNER_LOGIN: 'owner@github', HQ_TAILSCALE_OWNER_EMAIL: 'owner@example.test' });
const { db } = await import('../server/dist/db.js');
const { api } = await import('../server/dist/routes.js');
const { configApi } = await import('../server/dist/routes-config.js');
const { mcpApi } = await import('../server/dist/mcp.js');
const { meetingApi } = await import('../server/dist/meeting/routes.js');
const { hooksApi } = await import('../server/dist/routes-hooks.js');
const { officeApi } = await import('../server/dist/routes-office.js');
const { mcpToken } = await import('../server/dist/engine.js');
const { initSubagents } = await import('../server/dist/agent/subagents.js');
const { statusDoor, heardStatusBots, IDLE_LASTS_MS } = await import('../server/dist/status-door.js');
const { REPORT_LASTS_MS } = await import('../server/dist/presence.js');
initSubagents();
db.exec(`
  INSERT INTO users (id, email, name, created_at) VALUES ('owner', 'owner@example.test', 'Jo', 0), ('other', 'other@example.test', 'Al', 0);
  INSERT INTO auth_sessions (token, user_id, created_at, expires_at) VALUES ('browser', 'owner', 0, 9999999999999);
  INSERT INTO bots (id, user_id, name, instructions, created_at, updated_at) VALUES ('trevor', 'owner', 'Trevor', '', 0, 0);
`);
const newKey = () => crypto.randomBytes(32).toString('base64url');
const hash = (key) => crypto.createHash('sha256').update(key).digest('hex');
const command = (args, input = '') => execFileSync(process.execPath, ['deploy/ops/status-bot.mjs', ...args], { input, encoding: 'utf8' }).trim();
const say = async (key, body, headers = {}) => statusDoor.request('/bot-status', { method: 'POST',
  headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const KEY = newKey();
assert.equal(command(['add', 'Far helper'], hash(KEY)), 'added');
const heard = () => heardStatusBots('owner');
// Each test in an hour of its own, as the counts of a minute go on.
let hour = Date.now();
const clock = () => { hour += 3600_000; mock.timers.enable({ apis: ['setTimeout', 'Date'], now: hour }); };
test.beforeEach(clock);
test.afterEach(() => { mock.timers.tick(IDLE_LASTS_MS); mock.timers.reset(); });

test('it says working and not working; without a word nobody knows', async () => {
  assert.deepEqual(heard(), []);
  const since = Date.now() - 5000;
  const answer = await say(KEY, { state: 'working', since });
  assert.deepEqual([answer.status, await answer.text()], [204, '']);
  assert.deepEqual(heard(), [{ name: 'Far helper', state: 'working', since }]);
  await say(KEY, { state: null, since });
  assert.deepEqual(heard(), [{ name: 'Far helper', state: null, since: null }]);
  mock.timers.tick(IDLE_LASTS_MS - 1);
  assert.equal(heard().length, 1);
  mock.timers.tick(1);
  assert.deepEqual(heard(), []);
  await say(KEY, { state: 'working', since });
  mock.timers.tick(REPORT_LASTS_MS);
  assert.deepEqual(heard(), []);
  assert.deepEqual(heardStatusBots('other'), []);
});

test('since is never later than now nor longer ago than a day', async () => {
  const now = Date.now();
  for (const [given, taken] of [[now + 1e9, now], [0, now - 24 * 3600_000]]) {
    await say(KEY, { state: null, since: 0 });
    await say(KEY, { state: 'working', since: given });
    assert.equal(heard()[0].since, taken);
  }
});

test('no other body is taken, and no answer says why', async () => {
  const since = Date.now();
  for (const [body, status] of [['', 400], ['{', 400], [null, 400], [[], 400], [{ state: 'working' }, 400], [{ since }, 400], [{ state: 'waiting', since }, 400], [{ state: 'working', since: '5' }, 400],
    [{ state: 'working', since: 1.5 }, 400], [{ state: 'working', since: -1 }, 400], [{ state: 'working', since, text: 'secret' }, 400], [{ state: 'working', since, x: 'y'.repeat(200) }, 413]]) {
    const answer = await say(KEY, body);
    assert.deepEqual([answer.status, await answer.text()], [status, ''], JSON.stringify(body));
  }
  assert.deepEqual(heard(), []);
});

test('no key, a wrong one and the token of a real Bot get 401; every other route and method 404', async () => {
  const body = { state: 'working', since: 1 };
  for (const key of ['', newKey(), 'x', KEY.slice(1), `${KEY}a`, hash(KEY), mcpToken('trevor')]) {
    const answer = await say(key, body);
    assert.deepEqual([answer.status, await answer.text()], [401, '']);
  }
  const headers = { authorization: `Bearer ${KEY}`, 'tailscale-user-login': 'owner@github', origin: 'https://office.girke.dev', cookie: 'bothq_session=browser' };
  for (const [method, at] of [['GET', '/bot-status'], ['PUT', '/bot-status'], ['OPTIONS', '/bot-status'], ['POST', '/bot-status/'], ['POST', '/bot-status/x'], ['POST', '/'], ['GET', '/'], ['GET', '/api/health'],
    ['GET', '/api/bots'], ['GET', '/api/office/bots'], ['POST', '/mcp/trevor'], ['POST', '/mcp/trevor/status'], ['POST', '/bot-status/../api/bots']]) {
    const answer = await statusDoor.request(at, { method, headers });
    assert.deepEqual([answer.status, await answer.text()], [404, ''], `${method} ${at}`);
  }
});

test('its key opens nothing of Bot HQ, and Bot HQ does not list it', async () => {
  const { id } = db.prepare('SELECT id FROM status_bots').get();
  const app = new Hono().route('/mcp', mcpApi).route('/api/meeting', meetingApi).route('/hooks', hooksApi).route('/api/office', officeApi).route('/api', api).route('/api', configApi);
  for (const [method, at] of [['POST', '/mcp/trevor'], ['POST', `/mcp/${id}`], ['POST', '/mcp/primary'], ['POST', '/mcp/trevor/status'], ['POST', `/mcp/${id}/status`], ['POST', '/api/meeting/session'], ['POST', '/api/meeting/end'],
    ['POST', '/hooks/trevor/x'], ['POST', `/hooks/${id}/x`], ['GET', '/api/bots'], ['GET', '/api/events'], ['GET', '/api/office/bots'], ['GET', '/api/office/trevor'], ['POST', '/api/office/trevor'], ['POST', '/bot-status']]) {
    const { status } = await app.request(at, { method, headers: { authorization: `Bearer ${KEY}` }, ...(method === 'POST' ? { body: '{}' } : {}) });
    assert([401, 404].includes(status), `${method} ${at}: ${status}`);
  }
  await say(KEY, { state: 'working', since: 1 });
  const listed = await (await app.request('/api/bots', { headers: { cookie: 'bothq_session=browser' } })).text();
  assert(listed.includes('Trevor') && !listed.includes('Far helper') && !listed.includes(id));
  assert.equal((await app.request('/mcp/trevor/status', { method: 'POST', headers: { authorization: `Bearer ${mcpToken('trevor')}` }, body: '{"state":null}' })).status, 204);
  const response = await app.request('/api/office/bots', { headers: { 'tailscale-user-login': 'owner@github', origin: 'https://office.girke.dev' } });
  const reader = response.body.getReader();
  const told = JSON.parse(new TextDecoder().decode((await reader.read()).value).match(/^data: (.*)$/m)[1]);
  assert.deepEqual(told.map(({ name, state }) => [name, state]), [['Trevor', null], ['Far helper', 'working']]);
  await reader.cancel();
});

test('too many in a minute are refused, and a flood without a key does not silence the Bot', async () => {
  const idle = { state: null, since: 1 };
  let last;
  for (let i = 0; i <= 90; i++) last = await say(newKey(), idle);
  assert.equal(last.status, 429);
  assert.equal((await say(KEY, idle)).status, 204);
  for (let i = 0; i < 90; i++) last = await say(KEY, idle);
  assert.equal(last.status, 429);
  mock.timers.tick(61_000);
  assert.equal((await say(KEY, idle)).status, 204);
});

test('only the hash is stored; a new key ends the old one, and without the entry no key is worth anything', async () => {
  const idle = { state: null, since: 1 }, next = newKey();
  assert(!JSON.stringify(db.prepare('SELECT * FROM status_bots').all()).includes(KEY));
  assert.equal(command(['add', 'Far helper'], hash(next)), 'new key');
  assert.equal((await say(KEY, idle)).status, 401);
  assert.equal((await say(next, idle)).status, 204);
  assert.equal(command(['list']), 'Far helper');
  assert.equal(command(['remove', 'Far helper']), 'removed');
  assert.equal((await say(next, idle)).status, 401);
  assert.deepEqual(heard(), []);
});

// The program on the other computer (deploy/status-door/reporter.py), with a made-up Hermes and a made-up door.
test('the reporter tells of a turn from the socket, repeats it, and sends nothing else', { timeout: 30_000 }, async () => {
  mock.timers.reset();
  const home = fs.mkdtempSync('/tmp/reporter-');
  let turns = 0;
  const asked = new Set();
  const hermes = net.createServer((line) => line.on('data', (data) => { asked.add(String(data)); line.end(`${JSON.stringify({ ok: true, result: { active_agents: turns, active_work: [{ goal: 'a secret' }] } })}\n`); }));
  await new Promise((done) => hermes.listen(path.join(home, 'gateway.sock'), done));
  const got = [];
  const door = http.createServer((request, response) => {
    let body = '';
    request.on('data', (part) => { body += part; });
    request.on('end', () => { got.push([request.method, request.url, request.headers.authorization, JSON.parse(body)]); response.writeHead(204).end(); });
  });
  await new Promise((done) => door.listen(0, '127.0.0.1', done));
  fs.writeFileSync(path.join(home, 'door.json'), JSON.stringify({ url: `http://127.0.0.1:${door.address().port}/bot-status`, key: 'the-key' }), { mode: 0o600 });
  const reporter = spawn('python3', ['-I', 'deploy/status-door/reporter.py', path.join(home, 'door.json')], { env: { ...process.env, HERMES_HOME: home } });
  let output = '';
  reporter.stdout.on('data', (data) => { output += data; });
  reporter.stderr.on('data', (data) => { output += data; });
  const until = async (n) => { while (got.length < n) await new Promise((done) => setTimeout(done, 20)); };
  try {
    await until(1);
    const began = Date.now();
    turns = 1;
    await until(3);
    turns = 0;
    await until(4);
    assert.deepEqual(got.map(([, , , { state }]) => state), [null, 'working', 'working', null]);
    for (const [method, url, authorization, body] of got) assert.deepEqual([method, url, authorization, Object.keys(body)], ['POST', '/bot-status', 'Bearer the-key', ['state', 'since']]);
    assert.equal(got[1][3].since, got[2][3].since);
    assert(got[1][3].since >= began - 50 && got[1][3].since <= Date.now());
    assert.deepEqual([...asked], ['{"verb": "active-work", "id": 1, "protocol": 1}\n']);
    door.close();
    door.closeAllConnections();
    turns = 1;
    await new Promise((done) => setTimeout(done, 2500));
    assert(output.length > 0 && !output.includes('the-key'), output);
  } finally {
    reporter.kill();
    hermes.close();
    door.close();
    fs.rmSync(home, { recursive: true });
    clock();
  }
});

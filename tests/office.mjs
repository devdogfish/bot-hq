// Offline, against the built server: the office's page reads who works, and talks with Trevor, and nothing else (devdogfish/office#35, #26).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';

Object.assign(process.env, { DB_PATH: ':memory:', HQ_LIBRARY_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'office-')), SESSION_SECRET: 'office-test', HQ_LOCAL_ENGINES: '0', HQ_HOST: '127.0.0.1',
  HQ_TAILSCALE_OWNER_LOGIN: 'owner@github', HQ_TAILSCALE_OWNER_EMAIL: 'owner@example.test',
  HQ_CALLS_URL: 'https://quantself.test', HQ_CALLS_KEY: 'calls-key' });
const { db } = await import('../server/dist/db.js');
const { initSubagents } = await import('../server/dist/agent/subagents.js');
const { officeApi } = await import('../server/dist/routes-office.js');
const { isBotBusy, setBotPaused } = await import('../server/dist/agent/loop.js');
const { api } = await import('../server/dist/routes.js');
const { configApi } = await import('../server/dist/routes-config.js');
const { appendRow, clearConversation, setLive, updateRow } = await import('../server/dist/store.js');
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

test('the office reaches nothing else of Bot HQ', async () => {
  for (const [method, path] of [['GET', '/api/bots'], ['GET', '/api/events'], ['GET', '/api/bots/t/rows'], ['POST', '/api/bots/t/messages'], ['GET', '/api/office/rows'], ['OPTIONS', '/api/bots'],
    ['OPTIONS', '/api/bots/t/messages'], ['OPTIONS', '/api/office/bots'], ['GET', '/api/office/stacy'], ['POST', '/api/office/s'], ['POST', '/api/office/trevor/s'],
    ['GET', '/api/office/trevor/rows'], ['PUT', '/api/office/trevor'], ['PATCH', '/api/office/trevor'], ['DELETE', '/api/office/trevor'], ['POST', '/api/bots/t/interrupt'],
    ['PATCH', '/api/bots/t/pause'], ['POST', '/api/approvals/x'], ['GET', '/api/bots/t/files'], ['GET', '/api/bots/t/files/raw?path=x.md'], ['GET', '/api/office/trevor/approval'], ['POST', '/api/office/trevor/file'], ['GET', '/api/office/trevor/files']]) {
    const response = await ask(OWNER, path, method);
    assert([401, 404].includes(response.status), `${method} ${path}: ${response.status}`);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }
});

const TREVOR = '/api/office/trevor';
const ID = '11111111-2222-4333-8444-555555555555';
const send = (body, headers = {}) => app.request(TREVOR, { method: 'POST', headers: { ...OWNER, 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const sentRows = () => db.prepare("SELECT bot_id, body FROM rows WHERE json_extract(body, '$.role')='user' ORDER BY created_at, seq").all().map(({ bot_id, body }) => [bot_id, JSON.parse(body).text]);
const idle = async () => { while (isBotBusy('t')) await new Promise((done) => setTimeout(done, 5)); };

test('the Owner reads the conversation with Trevor and each change of it, without what others told him or what a step was given', async () => {
  clearConversation('t');
  appendRow('s', 'message', { type: 'message', role: 'user', text: 'for Stacy' });
  appendRow('t', 'message', { type: 'message', role: 'user', text: 'Hello' });
  appendRow('t', 'message', { type: 'message', role: 'user', text: 'from Stacy', from: { kind: 'bot', id: 's', name: 'Stacy Ross' } });
  appendRow('t', 'message', { type: 'message', role: 'user', text: 'a routine', from: { kind: 'routine', id: 'r', name: 'Daily' } });
  appendRow('t', 'tool-call', { type: 'tool-call', callId: 'x', name: 'terminal', label: 'Running a step', status: 'done', args: { a: 'a step' } });
  appendRow('t', 'card', { type: 'card', card: 'approval', approvalId: 'a', title: 'Send it', detail: 'a detail', tool: 'x', args: { a: 'an argument' }, choices: ['once', 'deny'], status: 'pending' });
  const response = await ask(OWNER, TREVOR);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), OFFICE);
  assert.equal(response.headers.get('set-cookie'), null);
  const reader = response.body.getReader();
  const next = async () => {
    const told = JSON.parse(new TextDecoder().decode((await reader.read()).value).match(/^data: (.*)$/m)[1]);
    return { ...told, lines: told.lines.map(({ at, ...line }) => line) };
  };
  assert.deepEqual(await next(), { start: true, state: null, lines: [{ seq: 1, by: 'owner', text: 'Hello' }, { seq: 4, by: 'step', text: 'Running a step', status: 'done' },
    { seq: 5, by: 'trevor', approval: true, text: 'Send it', asks: { id: 'a', detail: 'a detail', choices: ['once', 'deny'] } }] });
  updateRow('t', 5, { type: 'card', card: 'approval', approvalId: 'a', title: 'Send it', detail: '', tool: 'x', args: {}, status: 'denied' });
  assert.deepEqual((await next()).lines, [{ seq: 5, by: 'trevor', approval: true, text: '' }]);
  setLive('t', { isRunning: true, startedAt: 5 });
  assert.deepEqual(await next(), { start: false, state: 'working', lines: [] });
  const { seq } = appendRow('t', 'message', { type: 'message', role: 'assistant', text: 'Good', streaming: true });
  assert.deepEqual(await next(), { start: false, state: 'working', lines: [{ seq, by: 'trevor', text: 'Good', writing: true }] });
  updateRow('t', seq, { type: 'message', role: 'assistant', text: 'Good evening', streaming: false });
  assert.deepEqual((await next()).lines, [{ seq, by: 'trevor', text: 'Good evening' }]);
  // Not a word about Stacy or an event; the next thing told is the question.
  appendRow('s', 'message', { type: 'message', role: 'assistant', text: 'of Stacy' });
  appendRow('t', 'event', { type: 'event', event: 'computer', text: 'an event' });
  await new Promise((done) => setTimeout(done, 10));
  const question = appendRow('t', 'card', { type: 'card', card: 'question', question: 'Which?', options: ['A', 'B'], status: 'pending' });
  assert.deepEqual((await next()).lines, [{ seq: question.seq, by: 'trevor', text: 'Which?', choices: ['A', 'B'] }]);
  setLive('t', { isRunning: false, startedAt: null });
  assert.equal((await next()).state, null);
  clearConversation('t');
  assert.deepEqual(await next(), { start: true, state: null, lines: [] });
  await reader.cancel();
});

test('a message from the office is the Owner\'s message to Trevor, once, however often it is sent', async () => {
  const before = sentRows().length;
  const answers = await Promise.all([1, 2, 3].map(() => send({ id: ID, text: ' Good morning ' })));
  const seqs = await Promise.all(answers.map(async (answer) => { assert.equal(answer.status, 200); return (await answer.json()).seq; }));
  assert.equal(new Set(seqs).size, 1);
  assert.equal(answers[0].headers.get('access-control-allow-origin'), OFFICE);
  assert.equal(answers[0].headers.get('set-cookie'), null);
  await idle();
  // Also when the conversation was cleared in between.
  clearConversation('t');
  assert.equal((await send({ id: ID, text: 'Good morning' })).status, 200);
  assert.equal((await send({ id: ID, text: 'Something else' })).status, 409);
  assert.deepEqual(sentRows().slice(before), [['t', 'Good morning']]);
  await idle();
});

test('nothing is sent from another origin or login, as a simple request, or to another Bot', async () => {
  const before = sentRows();
  const good = { id: ID.replace('1', '2'), text: 'Hi' };
  for (const headers of [{ origin: 'https://evil.example' }, { origin: `${OFFICE}.evil.example` }, { origin: 'https://bots.girke.dev' }, { origin: 'null' }, { origin: '' },
    { 'tailscale-user-login': 'someone@github' }, { 'tailscale-user-login': '' }]) {
    for (const response of [await send(good, headers), await ask({ ...OWNER, ...headers }, TREVOR), await ask({ ...OWNER, ...headers }, TREVOR, 'OPTIONS')]) {
      assert.equal(response.status, 404);
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    }
  }
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain; application/json', '']) {
    assert.equal((await send(good, { 'content-type': type })).status, 415);
  }
  for (const body of ['', 'x', 'null', '[]', { text: 'Hi' }, { ...good, id: 'x' }, { ...good, text: ' ' }, { ...good, text: 5 }, { ...good, text: 'x'.repeat(8001) },
    { ...good, bot: 's' }, { ...good, botId: 's' }, { ...good, mode: 'draft' }]) {
    assert.equal((await send(body)).status, 400, JSON.stringify(body).slice(0, 60));
  }
  setBotPaused('t', true);
  assert.equal((await send(good)).status, 409);
  setBotPaused('t', false);
  db.prepare("UPDATE bots SET archived_at=1 WHERE id='t'").run();
  assert.equal((await send(good)).status, 404);
  assert.equal((await ask(OWNER, TREVOR)).status, 404);
  db.prepare("UPDATE bots SET archived_at=NULL WHERE id='t'").run();
  assert.deepEqual(sentRows(), before);
});

test('the browser may ask first, for this one address', async () => {
  const response = await ask(OWNER, TREVOR, 'OPTIONS');
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), OFFICE);
  assert.equal(response.headers.get('access-control-allow-headers'), 'content-type');
  assert.equal(response.headers.get('access-control-allow-credentials'), null);
});

const post = (path, body, headers = {}) => app.request(path, { method: 'POST', headers: { ...OWNER, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const STRANGERS = [{ origin: 'https://evil.example' }, { origin: 'https://bots.girke.dev' }, { origin: '' }, { 'tailscale-user-login': 'someone@github' }, { 'tailscale-user-login': '' }];

test('the Owner decides from the office on what Trevor asked, and on nothing else', async () => {
  const path = '/api/office/trevor/approval';
  const ask = (bot, id) => {
    const { seq } = appendRow(bot, 'card', { type: 'card', card: 'approval', approvalId: id, title: 'Send it', detail: '', tool: 'x', args: {}, choices: ['once', 'deny'], status: 'pending' });
    db.prepare("INSERT INTO approvals (id, bot_id, row_seq, call_id, tool, status, created_at) VALUES (?, ?, ?, '', 'x', 'pending', 0)").run(id, bot, seq);
  };
  const statusOf = (id) => db.prepare('SELECT status FROM approvals WHERE id=?').get(id).status;
  ask('t', 'mine');
  ask('s', 'of-stacy');
  for (const headers of STRANGERS) assert.equal((await post(path, { id: 'mine', decision: 'once' }, headers)).status, 404);
  assert.equal((await post(path, { id: 'mine', decision: 'once' }, { 'content-type': 'text/plain' })).status, 415);
  for (const body of [{ id: 'mine' }, { id: 'mine', decision: 'yes' }, { id: 5, decision: 'once' }, { id: 'mine', decision: 'once', bot: 's' }]) assert.equal((await post(path, body)).status, 400);
  assert.equal((await post(path, { id: 'of-stacy', decision: 'once' })).status, 404);
  assert.equal((await post(path, { id: 'none', decision: 'once' })).status, 404);
  assert.deepEqual([statusOf('mine'), statusOf('of-stacy')], ['pending', 'pending']);
  // Nothing waits for this one any more, as after a restart: it runs out and is never given.
  assert.equal((await post(path, { id: 'mine', decision: 'once' })).status, 200);
  assert.equal(statusOf('mine'), 'expired');
  assert.equal((await app.request(path, { method: 'OPTIONS', headers: OWNER })).headers.get('access-control-allow-methods'), 'POST');
});

test('the Owner opens in the office the files that Trevor saved in the conversation, and nothing else of his Library', async () => {
  const { writeLibraryFile } = await import('../server/dist/library.js');
  await writeLibraryFile('t', 'my_notes.md', '# Notes');
  await writeLibraryFile('t', 'other.md', 'not shown in the conversation');
  const step = (args, more = {}) => appendRow('t', 'tool-call', { type: 'tool-call', callId: 'f', name: 'save_file', label: 'Saving a file', status: 'done', args, ...more }).seq;
  const file = (seq, headers = {}) => app.request(`/api/office/trevor/file?seq=${seq}`, { headers: { ...OWNER, ...headers } });
  const saved = step({ filename: 'my notes.md', content: 'x' }, { summary: 'Saved my_notes.md' });
  const response = await file(saved);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '# Notes');
  assert.equal(response.headers.get('access-control-allow-origin'), OFFICE);
  assert.equal(response.headers.get('content-type'), 'application/octet-stream');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  for (const headers of STRANGERS) assert.equal((await file(saved, headers)).status, 404);
  for (const seq of [step({ filename: 'gone.md' }), step({ filename: '../../../etc/passwd' }), step({ filename: 'my notes.md' }, { status: 'running' }), step({ filename: 'my notes.md' }, { name: 'terminal' }),
    1, '', 'x', `${saved}&path=other.md&seq=x`, '1;2']) {
    const answer = await file(seq);
    assert(answer.status === 404 || await answer.text() === '# Notes', String(seq));
  }
  const reader = (await app.request(TREVOR, { headers: OWNER })).body.getReader();
  const told = JSON.parse(new TextDecoder().decode((await reader.read()).value).match(/^data: (.*)$/m)[1]);
  await reader.cancel();
  const { at, ...line } = told.lines.find(({ seq }) => seq === saved);
  // Its name, and not a word of what is in it.
  assert.deepEqual(line, { seq: saved, by: 'step', text: 'Saving a file', status: 'done', summary: 'Saved my_notes.md', file: 'my_notes.md' });
});

const CALL = '/api/office/trevor/call';
const VOICE = 'voice-0b0e0f4a-9f4c-4a6e-8a51-1d2f3c4b5a69';
const JSON_TYPE = { 'content-type': 'application/json' };
const call = (method, body, headers = {}) => app.request(CALL, { method, headers: { ...OWNER, ...JSON_TYPE, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const report = { endedBy: 'owner', steps: { agentIn: 900, ended: 9000 } };
const asked = [];
let answer = () => Response.json({ id: VOICE, url: 'wss://livekit.test', token: 'jwt', agent: 'bot-trevor', agentName: 'Trevor' });
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  if (!request.url.startsWith('https://quantself.test/')) return realFetch(input, init);
  asked.push([new URL(request.url).pathname, await request.json()]);
  return answer();
};
test.after(() => { globalThis.fetch = realFetch; });

test('nobody else starts or ends a call, and nothing but Trevor can be named', async () => {
  for (const headers of [{ origin: 'https://evil.example' }, { origin: `${OFFICE}.evil.example` }, { origin: 'https://bots.girke.dev' }, { origin: 'null' }, { origin: '' },
    { 'tailscale-user-login': 'someone@github' }, { 'tailscale-user-login': '' }]) {
    for (const response of [await call('POST', {}, headers), await call('DELETE', { id: VOICE, ...report }, headers), await ask({ ...OWNER, ...headers }, CALL, 'OPTIONS')]) {
      assert.equal(response.status, 404);
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    }
  }
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'text/plain; application/json', '']) assert.equal((await call('POST', {}, { 'content-type': type })).status, 415);
  for (const body of ['', 'null', '[]', '1', { agent: 'stacy' }, { botId: 's' }, { record: false }]) assert.equal((await call('POST', body)).status, 400);
  for (const [method, path] of [['GET', CALL], ['PUT', CALL], ['POST', `${CALL}/end`], ['POST', '/api/office/stacy/call'], ['POST', '/api/calls'], ['POST', `/api/calls/${VOICE}/end`], ['GET', '/api/voice/options']]) {
    assert([401, 404].includes((await app.request(path, { method, headers: { ...OWNER, ...JSON_TYPE }, ...(method === 'GET' ? {} : { body: '{}' }) })).status), `${method} ${path}`);
  }
  // A call that the office did not start.
  assert.equal((await call('DELETE', { id: VOICE, ...report })).status, 404);
  setBotPaused('t', true);
  assert.equal((await call('POST', {})).status, 409);
  setBotPaused('t', false);
  assert.deepEqual(asked, [], 'Quantself was not even asked');
  const allowed = await ask(OWNER, CALL, 'OPTIONS');
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get('access-control-allow-methods'), 'POST, DELETE');
});

test('one call at a time, with the way into that call and nothing more, and only that one can be ended', async () => {
  const { beginCall } = await import('../server/dist/voice/index.js');
  asked.length = 0;
  const both = await Promise.all([call('POST', {}), call('POST', {})]);
  assert.deepEqual(both.map(({ status }) => status), [200, 409]);
  assert.equal(both[0].headers.get('cache-control'), 'no-store');
  assert.equal(both[0].headers.get('set-cookie'), null);
  assert.deepEqual(await both[0].json(), { id: VOICE, url: 'wss://livekit.test', token: 'jwt', agent: 'bot-trevor' });
  assert.match((await both[1].json()).error, /already/);
  assert.deepEqual(asked, [['/api/v1/agent-calls', { agent: 'trevor' }]]);
  beginCall({ id: 't', user_id: 'owner', name: 'Trevor' }, 'xai', 'call');
  assert.equal((await call('POST', {})).status, 409);

  for (const body of [{ id: VOICE }, { id: VOICE, endedBy: 'x', steps: {} }, { id: VOICE, ...report, transcript: 'x' }, { id: VOICE, endedBy: 'owner', steps: { ended: 'x' } }, { id: VOICE, endedBy: 'owner', steps: { more: 1 } }]) {
    assert.equal((await call('DELETE', body)).status, 400);
  }
  assert.equal((await call('DELETE', { id: VOICE.replace('0b', '0c'), ...report })).status, 404);
  assert.equal(asked.length, 1);
  answer = () => new Response(null, { status: 204 });
  assert.equal((await call('DELETE', { id: VOICE, ...report })).status, 200);
  assert.deepEqual(asked[1], [`/api/v1/agent-calls/${VOICE}/end`, report]);

  // His entry of the call just ended is still open, and is no reason against the next call. One from elsewhere is.
  answer = () => Response.json({ message: 'internals' }, { status: 500 });
  const refused = await call('POST', {});
  assert.equal(refused.status, 503);
  assert.doesNotMatch(JSON.stringify(await refused.json()), /internals/);
  await new Promise((done) => setTimeout(done, 5));
  beginCall({ id: 't', user_id: 'owner', name: 'Trevor' }, 'xai', 'call');
  assert.equal((await call('POST', {})).status, 409);
});

test('a call that nobody hangs up ends by itself', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() + 3 * 3600_000 });
  db.prepare("INSERT INTO bots (id, user_id, name, instructions, created_at, updated_at) VALUES ('t2', 'owner', 'Trevor', '', 0, 0)").run();
  db.prepare("UPDATE bots SET archived_at=1 WHERE id='t'").run(); // so that no entry of the tests before is in the way
  asked.length = 0;
  answer = () => Response.json({ id: VOICE, url: 'wss://livekit.test', token: 'jwt', agent: 'bot-trevor' });
  assert.equal((await call('POST', {})).status, 200);
  t.mock.timers.tick(2 * 3600_000 - 1);
  assert.equal(asked.length, 1);
  t.mock.timers.tick(1);
  t.mock.timers.reset();
  await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(asked[1], [`/api/v1/agent-calls/${VOICE}/end`, { endedBy: 'owner', steps: { agentIn: 0, ended: 7200000 } }]);
});

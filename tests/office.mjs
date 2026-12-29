// Offline, against the built server: the office's page reads who works, and talks with Trevor, and nothing else (devdogfish/office#35, #26).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';

Object.assign(process.env, { DB_PATH: ':memory:', SESSION_SECRET: 'office-test', HQ_LOCAL_ENGINES: '0', HQ_HOST: '127.0.0.1',
  HQ_TAILSCALE_OWNER_LOGIN: 'owner@github', HQ_TAILSCALE_OWNER_EMAIL: 'owner@example.test' });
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
    ['PATCH', '/api/bots/t/pause'], ['POST', '/api/approvals/x']]) {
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

test('the Owner reads the conversation with Trevor and each change of it, without his steps and what others told him', async () => {
  clearConversation('t');
  appendRow('s', 'message', { type: 'message', role: 'user', text: 'for Stacy' });
  appendRow('t', 'message', { type: 'message', role: 'user', text: 'Hello' });
  appendRow('t', 'message', { type: 'message', role: 'user', text: 'from Stacy', from: { kind: 'bot', id: 's', name: 'Stacy Ross' } });
  appendRow('t', 'message', { type: 'message', role: 'user', text: 'a routine', from: { kind: 'routine', id: 'r', name: 'Daily' } });
  appendRow('t', 'tool-call', { type: 'tool-call', callId: 'x', name: 'terminal', label: 'Running a step', status: 'done', args: { a: 'a step' } });
  appendRow('t', 'card', { type: 'card', card: 'approval', approvalId: 'a', title: 'Send it', detail: 'a detail', tool: 'x', args: { a: 'an argument' }, status: 'pending' });
  const response = await ask(OWNER, TREVOR);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), OFFICE);
  assert.equal(response.headers.get('set-cookie'), null);
  const reader = response.body.getReader();
  const next = async () => {
    const told = JSON.parse(new TextDecoder().decode((await reader.read()).value).match(/^data: (.*)$/m)[1]);
    return { ...told, lines: told.lines.map(({ at, ...line }) => line) };
  };
  assert.deepEqual(await next(), { start: true, state: null, lines: [{ seq: 1, by: 'owner', text: 'Hello' }, { seq: 5, by: 'trevor', approval: true, text: 'Send it' }] });
  updateRow('t', 5, { type: 'card', card: 'approval', approvalId: 'a', title: 'Send it', detail: '', tool: 'x', args: {}, status: 'denied' });
  assert.deepEqual((await next()).lines, [{ seq: 5, by: 'trevor', approval: true, text: '' }]);
  setLive('t', { isRunning: true, startedAt: 5 });
  assert.deepEqual(await next(), { start: false, state: 'working', lines: [] });
  const { seq } = appendRow('t', 'message', { type: 'message', role: 'assistant', text: 'Good', streaming: true });
  assert.deepEqual(await next(), { start: false, state: 'working', lines: [{ seq, by: 'trevor', text: 'Good', writing: true }] });
  updateRow('t', seq, { type: 'message', role: 'assistant', text: 'Good evening', streaming: false });
  assert.deepEqual((await next()).lines, [{ seq, by: 'trevor', text: 'Good evening' }]);
  // Not a word about Stacy or his steps; the next thing told is the question.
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

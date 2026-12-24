// Offline, in process: node --import tsx --test tests/meeting-routes.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, beforeEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Hono } from 'hono';

Object.assign(process.env, {
  DB_PATH: ':memory:',
  SESSION_SECRET: 'meeting-test',
  XAI_API_KEY: 'test-xai-key',
  HQ_LOCAL_ENGINES: '1',
  HERMES_HOME_PRIMARY: '/nonexistent/meeting-test-home',
  HERMES_URL: 'https://hermes.meeting.test',
  HERMES_KEY: 'test-hermes-key',
});

const requests = [];
const realFetch = globalThis.fetch;
const http = {
  async fetch(request, payload) {
    switch (new URL(request.url).pathname) {
      case '/v1/realtime/client_secrets':
        assert.equal(request.headers.get('Authorization'), 'Bearer test-xai-key');
        assert.deepEqual(payload, { expires_after: { seconds: 300 } });
        assert.equal(request.redirect, 'error');
        return Response.json({ value: 'ephemeral-test-secret', expires_at: Math.floor(Date.now() / 1000) + 300 });
      case '/v1/responses':
        if (new URL(request.url).hostname === 'hermes.meeting.test') {
          return new Response('event: run.completed\ndata: {"output":"Rollout checked."}\n\n', {
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
        return Response.json({ object: 'response', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Discussed the rollout.' }] }] });
      default:
        assert.fail(`Unexpected request ${request.url}`);
    }
  },
};
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const payload = request.body ? await request.json() : null;
  requests.push({ url: request.url, payload });
  return http.fetch(request, payload);
};
after(() => { globalThis.fetch = realFetch; });

const { db } = await import('../server/src/db.ts');
const { mcpToken } = await import('../server/src/engine.ts');
const { appendRow, clearConversation, listRows } = await import('../server/src/store.ts');
const { isBotBusy, enqueueBotMessage } = await import('../server/src/agent/loop.ts');
const { closeInterruptedMeetings } = await import('../server/src/voice/index.ts');
const { initRooms } = await import('../server/src/agent/rooms.ts');
const { initSubagents } = await import('../server/src/agent/subagents.ts');
const { meetingApi } = await import('../server/src/meeting/routes.ts');
const { mcpApi } = await import('../server/src/mcp.ts');
const { api } = await import('../server/src/routes.ts');

initRooms();
initSubagents();
db.exec(`
  INSERT INTO users (id, email, name, created_at) VALUES ('owner', 'owner@example.test', 'Jo Tester', 0);
  INSERT INTO auth_sessions (token, user_id, created_at, expires_at) VALUES ('browser', 'owner', 0, 9999999999999);
  INSERT INTO bots (id, user_id, name, instructions, voice, created_at, updated_at, engine)
  VALUES ('stacy', 'owner', 'Stacy', 'Private Stacy instructions', 'eve', 0, 0, 'primary'),
         ('alex', 'owner', 'Alex', 'Private Alex instructions', 'luna', 0, 0, NULL);
`);

const app = new Hono().route('/mcp', mcpApi).route('/api/meeting', meetingApi).route('/api', api);
const bearer = (botId) => `Bearer ${mcpToken(botId)}`;
const cookie = 'bothq_session=browser';
// What the call service still sends along; Bot HQ needs none of it.
const meeting = { url: 'https://livekit.invalid/qs-stacy-room', platform: 'jitsi' };
const say = (speaker, text, at = 2000) => ({ speaker, text, at });

let time = Date.now();
beforeEach((t) => {
  time += 60_001;
  t.mock.method(Date, 'now', () => time);
});

function post(path, body, authorization, cookieHeader) {
  return app.request(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(authorization ? { authorization } : {}),
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function meetingPost(route, data, authorization = bearer('stacy'), status = 200) {
  const response = await post(`/api/meeting/${route}`, data, authorization);
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}

async function waitFor(condition) {
  for (let tries = 0; tries < 200 && !condition(); tries++) await delay(10);
  assert.ok(condition(), 'Expected the background work to finish');
}

test('the Atlas Serve target restores the stripped meeting mount', async () => {
  const runbook = readFileSync(new URL('../docs/atlas-deploy.md', import.meta.url), 'utf8');
  const serve = runbook.match(/^sudo tailscale serve --bg --https=8787 --set-path=(\/api\/meeting) (http:\/\/\S+)$/m);
  assert.ok(serve, 'Expected a meeting mount on the Agent listener');
  const [, mount, target] = serve;
  for (const route of ['secret', 'tool', 'updates', 'end']) {
    const stripped = `${mount}/${route}`.slice(mount.length);
    const upstream = `${new URL(target).pathname}${stripped}`;
    assert.equal((await post(upstream, {})).status, 401);
    assert.equal((await post(upstream, {}, bearer('stacy'))).status, 400);
    assert.equal((await post(stripped, {}, bearer('stacy'))).status, 404);
  }
});

test('meeting auth accepts the existing MCP bearer and binds the session to its bot', async () => {
  const before = requests.length;
  for (const route of ['session', 'secret', 'tool', 'end']) {
    assert.equal((await post(`/api/meeting/${route}`, meeting, undefined, cookie)).status, 401);
    await meetingPost(route, meeting, bearer('nonexistent'), 401);
    await meetingPost(route, meeting, mcpToken('stacy'), 401);
  }
  assert.equal(requests.length, before);

  const mcp = await post('/mcp/stacy', { jsonrpc: '2.0', id: 1, method: 'ping' }, bearer('stacy'));
  assert.equal(mcp.status, 200);
  const response = await post('/api/meeting/session', { ...meeting, bot_id: 'alex' }, bearer('stacy'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const session = await response.json();
  assert.deepEqual(Object.keys(session).sort(),
    ['call_id', 'client_secret', 'instructions', 'model', 'provider', 'sample_rate', 'tools', 'voice', 'ws_url']);
  assert.equal(session.provider, 'xai');
  assert.equal(session.client_secret, 'ephemeral-test-secret');
  assert.equal(session.sample_rate, 24000);
  assert.equal(session.voice, 'eve');
  assert.equal(new URL(session.ws_url).searchParams.get('model'), session.model);
  assert.match(session.instructions, /Stacy.*meeting/);
  assert.match(session.instructions, /speak only when you are asked/);
  assert.doesNotMatch(JSON.stringify(session), /Private Stacy|Jo Tester|test-xai-key|qs-stacy-room/);
  assert.deepEqual(session.tools.map((tool) => tool.name), ['send_task', 'mute_yourself', 'leave_meeting']);
  assert.match(session.instructions, /Never mention agents, handoffs/);
  assert.match(session.instructions, /Be open and candid/);
  assert.ok(listRows('stacy').some((row) => row.body.call?.id === session.call_id && row.body.call.phase === 'started'));
  assert.ok(!listRows('alex').some((row) => row.body.call?.id === session.call_id));
  await meetingPost('end', { call_id: session.call_id, transcript: [] });

  const alex = await meetingPost('session', {}, bearer('alex'));
  assert.equal(alex.voice, 'luna');
  assert.match(alex.instructions, /Alex/);
  await meetingPost('end', { call_id: alex.call_id, transcript: [] }, bearer('alex'));
});

test('primary MCP token loses access to the previous bot after reassignment', async (t) => {
  t.after(() => db.exec("UPDATE bots SET engine = 'primary' WHERE id = 'stacy'; UPDATE bots SET engine = NULL WHERE id = 'alex'"));
  const primary = bearer('primary');
  const { call_id } = await meetingPost('session', meeting, primary);
  db.exec("UPDATE bots SET engine = NULL WHERE id = 'stacy'; UPDATE bots SET engine = 'primary' WHERE id = 'alex'");
  await meetingPost('updates', { call_id }, primary, 404);
  await meetingPost('end', { call_id, transcript: [] });
});

test('transcripts are bounded and rate limits apply across bearer aliases', async () => {
  const { call_id } = await meetingPost('session', meeting);
  await meetingPost('end', { call_id, transcript: [say('Priya', 'a'.repeat(2 * 1024 * 1024))] }, bearer('stacy'), 413);
  for (let count = 0; count < 40; count++) await meetingPost('updates', { call_id });
  const response = await post('/api/meeting/updates', { call_id }, bearer('primary'));
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('Retry-After'), '60');
  await meetingPost('end', { call_id, transcript: [] });
});

test('tool relay queues work only for the bound bot and rejects another Bot’s call IDs', { timeout: 5000 }, async () => {
  const { call_id } = await meetingPost('session', { kind: 'call' });
  const tool = { call_id, name: 'send_task', arguments: { request: 'Check the rollout.' } };
  await meetingPost('tool', tool, bearer('alex'), 404);
  await meetingPost('updates', { call_id }, bearer('alex'), 404);
  await meetingPost('end', { call_id, transcript: [] }, bearer('alex'), 404);
  await meetingPost('tool', { ...tool, name: 'search_conversations', arguments: { scope: 'everything' } }, bearer('stacy'), 403);

  // Only what the caller says the Owner asked for becomes work.
  for (const host of [undefined, false]) assert.match((await meetingPost('tool', { ...tool, host })).output, /only the meeting host/);
  assert.ok(!listRows('stacy').some(({ body }) => body.text === tool.arguments.request));
  // Mute and leave are carried out by the Agent's own bridge, never relayed.
  await meetingPost('tool', { call_id, name: 'leave_meeting', arguments: {} }, bearer('stacy'), 400);
  // Finished meeting work waits for the bridge to pick it up, once.
  const { pushLanded } = await import('../server/src/meeting/landed.ts');
  pushLanded(call_id, 'Canva is open and my screen is shared.');
  assert.deepEqual((await meetingPost('updates', { call_id })).notes, ['Canva is open and my screen is shared.']);
  assert.deepEqual((await meetingPost('updates', { call_id })).notes, []);
  // With wait, the request is held and answers the moment a note lands (pushed, not polled).
  const held = meetingPost('updates', { call_id, wait: 5 });
  await delay(30);
  const pushedAt = Date.now();
  pushLanded(call_id, 'The draft is ready.');
  assert.deepEqual((await held).notes, ['The draft is ready.']);
  assert.ok(Date.now() - pushedAt < 1000);
  const start = requests.length;
  const handedOff = await meetingPost('tool', { ...tool, host: true, bot_id: 'alex' });
  assert.match(handedOff.output, /You are doing it now/);
  assert.doesNotMatch(handedOff.output, /^Handed off/);
  // Meeting requests run straight away, like chat requests; no approval card.
  await waitFor(() => requests.slice(start).some(({ url }) => url === 'https://hermes.meeting.test/v1/responses'));
  await waitFor(() => !isBotBusy('stacy'));
  assert.ok(!listRows('stacy').some(({ body }) => body.card === 'approval'));
  // The finished task waits for the meeting voice to report it.
  let landed = [];
  for (let tries = 0; tries < 50 && !landed.length; tries++) {
    landed = (await meetingPost('updates', { call_id })).notes;
    if (!landed.length) await delay(10);
  }
  assert.deepEqual(landed, ['Rollout checked.']);
  const row = listRows('stacy').find((row) => row.seq === handedOff.taskSeq);
  assert.equal(row.body.text, tool.arguments.request);
  assert.equal(row.body.from.id, call_id);
  const runs = requests.slice(start).filter(({ url }) => url === 'https://hermes.meeting.test/v1/responses');
  assert.equal(runs.length, 1);
  assert.match(runs[0].payload.input, /\[Meeting: Asked for in a live meeting with the Owner\..*\]\nCheck the rollout\./);
  assert.match(runs[0].payload.conversation, /^hq-stacy-/);
  assert.ok(!listRows('alex').some((row) => row.body.text === tool.arguments.request));

  // A teammate's later answer reaches the meeting too, as it does a voice call.
  assert.ok(enqueueBotMessage('alex', 'stacy', 'The rollout is done on my side.', 1));
  await waitFor(() => requests.slice(start).filter(({ url }) => url === 'https://hermes.meeting.test/v1/responses').length === 2);
  await waitFor(() => !isBotBusy('stacy'));
  let late = [];
  for (let tries = 0; tries < 50 && !late.length; tries++) {
    late = (await meetingPost('updates', { call_id })).notes;
    if (!late.length) await delay(10);
  }
  assert.deepEqual(late, ['Rollout checked.']);
  await meetingPost('end', { call_id, transcript: [] });

  // With no meeting going on, a teammate's answer is not queued for any call.
  assert.ok(enqueueBotMessage('alex', 'stacy', 'One more thing.', 1));
  await waitFor(() => requests.slice(start).filter(({ url }) => url === 'https://hermes.meeting.test/v1/responses').length === 3);
  await waitFor(() => !isBotBusy('stacy'));
  const { activeMeetingFor, takeLanded } = await import('../server/src/meeting/landed.ts');
  assert.equal(activeMeetingFor('stacy'), undefined);
  assert.deepEqual(takeLanded(call_id), []);
});

test('work from a call nobody polls for results still lands in the chat', { timeout: 5000 }, async () => {
  const { call_id } = await meetingPost('session', { kind: 'call' });
  const { taskSeq } = await meetingPost('tool', { call_id, name: 'send_task', arguments: { request: 'Send the notes.' }, host: true });
  const reply = () => listRows('stacy').find(({ seq, body }) => seq > taskSeq && body.type === 'message' && body.role === 'assistant');
  await waitFor(() => reply()?.body.text === 'Rollout checked.' && !isBotBusy('stacy'));
  await meetingPost('end', { call_id, transcript: [] });
});

const toGuest = [
  { speaker: 'Stacy', text: 'I am here.', at: 1000 },
  { speaker: 'Owner', text: 'I’ll send you the contract tomorrow.', at: 2000 },
];
const contractRuns = () => requests.filter(({ url, payload }) => url === 'https://hermes.meeting.test/v1/responses'
  && JSON.stringify(payload).includes('contract tomorrow')).length;
const recordOf = (call_id) => listRows('stacy').find(({ body }) => body.call?.id === call_id).body.call;

test('a call with the Owner alone hands its transcript to the Agent', { timeout: 5000 }, async () => {
  const { call_id } = await meetingPost('session', { kind: 'call' });
  const before = contractRuns();
  await meetingPost('end', { call_id, transcript: toGuest });
  await waitFor(() => contractRuns() === before + 1 && !isBotBusy('stacy'));
});

test('what the Owner tells a guest starts no work: a meeting, no mark or an unknown one', { timeout: 10_000 }, async () => {
  const before = contractRuns();
  for (const body of [{ kind: 'meeting' }, {}, meeting, { kind: 'Call' }, { kind: ['call'] }]) {
    time += 60_001;
    const { call_id } = await meetingPost('session', body);
    // A mark that only comes with the transcript changes nothing.
    await meetingPost('end', { call_id, transcript: toGuest, kind: 'call' });
    assert.ok(!isBotBusy('stacy'), JSON.stringify(body));
    assert.equal(recordOf(call_id).transcript[1].text, toGuest[1].text, 'it is still there to read');
  }
  assert.equal(contractRuns(), before);
});

const cards = (request) => listRows('stacy').filter(({ body }) => body.card === 'meeting-request' && body.request === request);
const hermesRuns = (text) => requests.filter(({ url, payload }) => url === 'https://hermes.meeting.test/v1/responses' && JSON.stringify(payload).includes(text)).length;
const decide = (seq, what, headers = [undefined, cookie], bot = 'stacy') => post(`/api/bots/${bot}/cards/${seq}/${what}`, {}, ...headers);
async function askedInMeeting(request, body = { kind: 'meeting' }) {
  time += 60_001;
  const session = await meetingPost('session', body);
  const answer = await meetingPost('tool', { call_id: session.call_id, name: 'send_task', arguments: { request }, host: true });
  assert.match(answer.output, /waits for the Owner/, JSON.stringify(body));
  assert.equal(answer.taskSeq, undefined);
  await meetingPost('end', { call_id: session.call_id, transcript: [say('Owner', request)] });
  return { seq: cards(request).at(-1).seq, session };
}

test('work asked for in a meeting waits for the Owner’s yes, and no Agent hears of it before', { timeout: 10_000 }, async () => {
  for (const [n, body] of [{ kind: 'meeting' }, {}, { kind: 'Call' }, { kind: ['call'] }].entries()) {
    const request = `Send Anna offer ${n}.`;
    const { seq, session } = await askedInMeeting(request, body);
    assert.match(session.instructions, /waits in the chat until the Owner says yes/);
    assert.doesNotMatch(session.instructions, /Say briefly that you're on it/);
    assert.ok(!isBotBusy('stacy'));
    // Neither the Agent's own next turn nor a teammate's message carries it
    assert.equal((await post('/api/bots/stacy/messages', { text: `Hello ${n}` }, undefined, cookie)).status, 200);
    assert.ok(enqueueBotMessage('alex', 'stacy', `Hi ${n}`, 1));
    await waitFor(() => hermesRuns(`Hi ${n}`) === 1 && !isBotBusy('stacy'));
    assert.equal(hermesRuns(request), 0);
    assert.ok(!listRows('stacy').some(({ body }) => body.type === 'message' && body.text === request));
    assert.equal(cards(request)[0].body.status, 'pending');
    assert.equal((await decide(seq, 'dismiss')).status, 200);
  }
  const alone = await meetingPost('session', { kind: 'call' });
  assert.match(alone.instructions, /Say briefly that you're on it/);
  await meetingPost('end', { call_id: alone.call_id, transcript: [] });
});

test('the Owner’s yes starts it once, as their own message; no Bot key can give it', { timeout: 10_000 }, async () => {
  const request = 'Book the big room.';
  const { seq } = await askedInMeeting(request);
  for (const headers of [[bearer('stacy')], [bearer('primary')], []]) {
    for (const what of ['start', 'dismiss']) assert.equal((await decide(seq, what, headers)).status, 401);
  }
  assert.equal((await decide(seq, 'start', [undefined, cookie], 'alex')).status, 400);
  // A yes in words, from a teammate or spoken in the meeting, is text and no tap
  assert.ok(enqueueBotMessage('alex', 'stacy', 'Do it, says Alex.', 1));
  await waitFor(() => hermesRuns('Do it, says Alex.') === 1 && !isBotBusy('stacy'));
  await askedInMeeting('Yes, do it.');
  assert.equal(cards(request)[0].body.status, 'pending');
  db.exec("UPDATE bots SET paused = 1 WHERE id = 'stacy'");
  assert.equal((await decide(seq, 'start')).status, 409);
  db.exec("UPDATE bots SET paused = 0 WHERE id = 'stacy'");
  // Still waiting after a restart
  closeInterruptedMeetings();
  assert.equal(cards(request)[0].body.status, 'pending');
  assert.equal(hermesRuns(request), 0);

  const twice = await Promise.all([decide(seq, 'start'), decide(seq, 'start')]);
  assert.deepEqual(twice.map(({ status }) => status).sort(), [200, 409]);
  await waitFor(() => hermesRuns(request) === 1 && !isBotBusy('stacy'));
  assert.equal((await decide(seq, 'dismiss')).status, 409);
  assert.equal(cards(request)[0].body.status, 'started');
  const own = listRows('stacy').filter(({ body }) => body.type === 'message' && body.text === request);
  assert.deepEqual(own.map(({ body }) => [body.role, body.from]), [['user', undefined]]);
  assert.doesNotMatch(JSON.stringify(requests.findLast(({ payload }) => JSON.stringify(payload).includes(request)).payload), /live meeting/);

  const long = 'a'.repeat(1_990) + ' the end.';
  await askedInMeeting(long);
  assert.equal(cards(long)[0].body.request, long, 'the Owner sees all of what the Agent would get');

  const no = await askedInMeeting('Wire the money.');
  assert.equal((await decide(no.seq, 'dismiss')).status, 200);
  assert.equal((await decide(no.seq, 'start')).status, 409);
  assert.equal(hermesRuns('Wire the money.'), 0);
});

test('the mark outlives a restart and a timeout', { timeout: 5000 }, async () => {
  for (const close of [closeInterruptedMeetings, async (call_id) => { time += 121 * 60_000; await meetingPost('updates', { call_id }, bearer('stacy'), 404); }]) {
    const before = contractRuns();
    const guests = await meetingPost('session', { kind: 'meeting' });
    const alone = await meetingPost('session', { kind: 'call' });
    await close(alone.call_id);
    if (close !== closeInterruptedMeetings) await meetingPost('updates', { call_id: guests.call_id }, bearer('stacy'), 404);
    await meetingPost('end', { call_id: guests.call_id, transcript: toGuest });
    assert.ok(!isBotBusy('stacy'));
    await meetingPost('end', { call_id: alone.call_id, transcript: toGuest });
    await waitFor(() => contractRuns() === before + 1 && !isBotBusy('stacy'));
  }
});

test('session rejects the long-lived API key even if returned by the mint endpoint', async (t) => {
  t.mock.method(http, 'fetch', () => Response.json({ value: 'test-xai-key', expires_at: Math.floor(Date.now() / 1000) + 300 }));
  const result = await meetingPost('session', meeting, bearer('stacy'), 502);
  assert.doesNotMatch(JSON.stringify(result), /test-xai-key/);
});

test('a running call gets a fresh voice secret without a second chat entry', async (t) => {
  const { call_id } = await meetingPost('session', meeting);
  const rows = listRows('stacy').length;
  time += 6 * 60_000; // the first secret is long expired
  let mint = () => Response.json({ value: 'second-secret', expires_at: Math.floor(time / 1000) + 300 });
  t.mock.method(http, 'fetch', () => mint());
  const response = await post('/api/meeting/secret', { call_id }, bearer('stacy'));
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await response.json(), { client_secret: 'second-secret', expires_at: Math.floor(time / 1000) + 300 });
  assert.equal(listRows('stacy').length, rows);
  await meetingPost('secret', { call_id }, bearer('alex'), 404);
  await meetingPost('secret', { call_id: 'nonsense' }, bearer('stacy'), 400);

  mint = () => new Response(null, { status: 500 });
  await meetingPost('secret', { call_id }, bearer('stacy'), 502);

  // The call ends while the secret is being minted.
  const asked = Promise.withResolvers(), minted = Promise.withResolvers();
  mint = () => { asked.resolve(); return minted.promise; };
  const late = meetingPost('secret', { call_id }, bearer('stacy'), 404);
  await asked.promise;
  await meetingPost('end', { call_id, transcript: [] });
  minted.resolve(Response.json({ value: 'too-late', expires_at: Math.floor(time / 1000) + 300 }));
  await late;
});

test('ongoing meetings survive two hours and abandoned rows close in place', async () => {
  const { call_id } = await meetingPost('session', meeting);
  const row = () => listRows('stacy').find(({ body }) => body.call?.id === call_id);
  const seq = row().seq;
  time += 90 * 60_000;
  await meetingPost('updates', { call_id });
  time += 90 * 60_000;
  await meetingPost('updates', { call_id });
  time += 120 * 60_000;
  await meetingPost('updates', { call_id }, bearer('stacy'), 404);
  assert.equal(row().seq, seq);
  assert.equal(row().body.call.phase, 'ended');
  assert.equal(row().body.text, 'Meeting timed out');
  const transcript = [say('Priya', 'Late but delivered.')];
  assert.equal((await meetingPost('end', { call_id, transcript })).seq, seq);
  assert.equal(row().body.call.transcript[0].text, transcript[0].text);

  const interrupted = await meetingPost('session', meeting);
  closeInterruptedMeetings();
  const recovered = listRows('stacy').find(({ body }) => body.call?.id === interrupted.call_id);
  assert.equal(recovered.body.call.phase, 'ended');
  assert.match(recovered.body.text, /restarted/);
});

test('a delayed summary stays on the original conversation generation', { timeout: 5000 }, async (t) => {
  const { call_id } = await meetingPost('session', meeting, bearer('alex'));
  const entered = Promise.withResolvers();
  const result = Promise.withResolvers();
  t.mock.method(http, 'fetch', () => { entered.resolve(); return result.promise; });
  const { seq } = await meetingPost('end', { call_id, transcript: [say('Priya', 'Deferred summary.')] }, bearer('alex'));
  const { generation } = listRows('alex').find((row) => row.seq === seq);
  await entered.promise;
  clearConversation('alex');
  for (let i = 1; i <= seq; i++) appendRow('alex', 'message', { type: 'message', role: 'user', text: `New message ${i}` });
  result.resolve(Response.json({ object: 'response', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Old meeting summary.' }] }] }));
  const oldRow = () => db.prepare("SELECT body FROM rows WHERE bot_id='alex' AND generation=? AND seq=?").get(generation, seq);
  await waitFor(() => oldRow()?.body.includes('Old meeting summary.'));
  assert.equal(listRows('alex').find((row) => row.seq === seq).body.text, `New message ${seq}`);
});

test('end stores attributed transcript and updates the chat with a summary', { timeout: 5000 }, async () => {
  const { call_id } = await meetingPost('session', meeting);
  const transcript = [say('Priya', 'We shipped the rollout.', 1234), say('Stacy', 'I will check the logs.', 2000)];
  const ended = await meetingPost('end', { call_id, transcript });
  const row = () => listRows('stacy').find(({ seq }) => seq === ended.seq);
  assert.deepEqual(row().body.call.transcript, [
    { ...transcript[0], role: 'user' },
    { ...transcript[1], role: 'assistant' },
  ]);
  assert.match(row().body.text, /Meeting ended/);
  await waitFor(() => row().body.call.summary === 'Discussed the rollout.');
  assert.match(row().body.text, /Discussed the rollout/);
  const model = requests.find(({ payload }) => payload?.input?.[1]?.content?.includes('We shipped the rollout.'));
  assert.match(model.payload.input[1].content, /Priya: We shipped the rollout\.\nStacy: I will check the logs\./);
  assert.equal((await meetingPost('end', { call_id, transcript })).seq, ended.seq);
  await meetingPost('end', { call_id, transcript }, bearer('alex'), 404);
  await meetingPost('updates', { call_id }, bearer('stacy'), 404);
  assert.equal(listRows('stacy').filter(({ body }) => body.call?.id === call_id && body.call.phase === 'ended').length, 1);
});

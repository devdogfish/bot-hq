// Offline, against the built server and a stand-in for OpenAI's Live socket: choosing GPT-Live, and the way an Agent reaches it.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { createRequire } from 'node:module';
import { after, test } from 'node:test';
import { Hono } from 'hono';
const { WebSocket, WebSocketServer } = createRequire(new URL('../server/package.json', import.meta.url))('ws');

const openai = http.createServer();
const sockets = new WebSocketServer({ noServer: true });
const opened = [];
let refusal = null;
openai.on('upgrade', (req, socket, head) => {
  opened.push(req.headers.authorization);
  if (refusal) return socket.end(`HTTP/1.1 ${refusal}\r\nContent-Length: 0\r\n\r\n`);
  sockets.handleUpgrade(req, socket, head, (ws) => sockets.emit('connection', ws));
});
const listen = async (server) => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port; };
const openaiPort = await listen(openai);
const hq = http.createServer();
const hqPort = await listen(hq);

Object.assign(process.env, {
  DB_PATH: ':memory:', SESSION_SECRET: 'live-test', HQ_LOCAL_ENGINES: '0', XAI_API_KEY: 'test-xai-key', HQ_GPT_LIVE_KEY: 'test-openai-key',
  HQ_GPT_LIVE_URL: `ws://127.0.0.1:${openaiPort}/v1/live/sessions`, MCP_BASE_URL: `http://127.0.0.1:${hqPort}`,
});
const logged = [];
for (const level of ['log', 'info', 'warn', 'error']) console[level] = (...args) => logged.push(args.map(String).join(' '));
const realFetch = globalThis.fetch;
globalThis.fetch = async () => Response.json({ value: 'xai-secret', expires_at: Math.floor(Date.now() / 1000) + 300 });
after(() => {  globalThis.fetch = realFetch; for (const s of [openai, hq]) { s.close(); s.closeAllConnections(); } });

const { db } = await import('../server/dist/db.js');
const { api } = await import('../server/dist/routes.js');
const { meetingApi } = await import('../server/dist/meeting/routes.js');
const { mcpToken } = await import('../server/dist/engine.js');
const { initRooms } = await import('../server/dist/agent/rooms.js');
const { initSubagents } = await import('../server/dist/agent/subagents.js');
const { attachLiveRelay } = await import('../server/dist/voice/gpt-live.js');
attachLiveRelay(hq);
initRooms();
initSubagents();
db.exec(`
  INSERT INTO users (id, email, name, created_at) VALUES ('owner', 'owner@example.test', 'Jo', 0);
  INSERT INTO auth_sessions (token, user_id, created_at, expires_at) VALUES ('browser', 'owner', 0, 9999999999999);
  INSERT INTO bots (id, user_id, name, instructions, voice, created_at, updated_at) VALUES ('mine', 'owner', 'Trevor', '', 'atlas', 0, 0);
`);
const app = new Hono().route('/api/meeting', meetingApi).route('/api', api);
async function send(method, path, body, headers) {
  const response = await app.request(path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
const choose = (body) => send('PATCH', '/api/bots/mine', body, { cookie: 'bothq_session=browser' });
const agent = (operation, body) => send('POST', `/api/meeting/${operation}`, body, { authorization: `Bearer ${mcpToken('mine')}` });
/** The status a refused connection got, or the open socket. */
const connect = (url, ticket) => new Promise((resolve) => {
  const ws = new WebSocket(url, { headers: ticket ? { Authorization: `Bearer ${ticket}` } : {} });
  ws.on('open', () => resolve(ws));
  ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
  ws.on('error', () => {});
});

test('a Bot changes its voice and gets the old one back', async () => {
  let { body: { bot } } = await choose({ voiceProvider: 'gpt-live' });
  assert.deepEqual([bot.voiceProvider, bot.voiceModel, bot.voice], ['gpt-live', 'gpt-live-1.2', 'meridian']);
  ({ body: { bot } } = await choose({ voice: 'stone', voiceModel: 'gpt-live-1.1' }));
  assert.deepEqual([bot.voice, bot.voiceModel], ['stone', 'gpt-live-1.1']);
  ({ body: { bot } } = await choose({ voiceProvider: 'xai' }));
  assert.deepEqual([bot.voiceProvider, bot.voice], ['xai', 'atlas']);
  assert.equal((await agent('session', { kind: 'call' })).body.provider, 'xai');
  ({ body: { bot } } = await choose({ voiceProvider: 'gpt-live' }));
  assert.deepEqual([bot.voice, bot.voiceModel], ['stone', 'gpt-live-1.1']);
});

test('a voice designed for the Owner is chosen by its name and spoken with its description, in calls and meetings', async () => {
  const { providers } = await (await app.request('/api/voice/options', { headers: { cookie: 'bothq_session=browser' } })).json();
  // A Bot of its own: sessions are counted per Bot and minute.
  db.prepare("INSERT INTO bots (id, user_id, name, instructions, voice, created_at, updated_at) VALUES ('don', 'owner', 'Tyler', '', 'atlas', 0, 0)").run();
  const { voices } = providers.find(({ id }) => id === 'gpt-live');
  const don = voices.find(({ name }) => name === 'The Don');
  assert.match(don.id, /^voice_/);
  const set = (body) => send('PATCH', '/api/bots/don', body, { cookie: 'bothq_session=browser' });
  const start = (body) => send('POST', '/api/meeting/session', body, { authorization: `Bearer ${mcpToken('don')}` });
  await set({ voiceProvider: 'gpt-live' });
  await set({ voice: don.id });
  for (const body of [{ kind: 'call' }, { silent: true }]) {
    const session = (await start(body)).body;
    assert.deepEqual(session.voice, { id: don.id });
    assert.match(session.instructions, /never needs to shout/);
  }
  await set({ voice: 'stone' });
  const plain = (await start({ kind: 'call' })).body;
  assert.equal(plain.voice, 'stone');
  assert.doesNotMatch(plain.instructions, /never needs to shout/);
});

test('a call speaks with it, a meeting with guests keeps the voice that can be silent', async () => {
  const { body: call } = await agent('session', { kind: 'call' });
  assert.deepEqual([call.provider, call.model, call.voice], ['gpt-live', 'gpt-live-1.1', 'stone']);
  assert.equal(call.ws_url, `ws://127.0.0.1:${hqPort}/api/meeting/live/sessions`);
  assert.doesNotMatch(JSON.stringify(call), /test-openai-key/);
  assert.equal(call.ears, undefined);
  const { body: held } = await agent('session', { kind: 'meeting', silent: true });
  assert.deepEqual([held.provider, held.ears.client_secret, held.ears.ws_url.split('?')[0]], ['gpt-live', 'xai-secret', 'wss://api.x.ai/v1/realtime']);
  assert.equal((await agent('secret', { call_id: held.call_id, ears: true })).body.client_secret, 'xai-secret');
  assert.notEqual((await agent('secret', { call_id: held.call_id })).body.client_secret, 'xai-secret');
  const { body: meeting } = await agent('session', { kind: 'meeting' });
  assert.equal(meeting.ears, undefined);
  assert.deepEqual([meeting.provider, meeting.voice, meeting.client_secret], ['xai', 'atlas', 'xai-secret']);
  // The setting changes while the call runs: its next secret is still for the voice it has.
  await choose({ voiceProvider: 'xai' });
  assert.notEqual((await agent('secret', { call_id: call.call_id })).body.client_secret, 'xai-secret');
  await choose({ voiceProvider: 'gpt-live' });
});

test('a ticket opens one connection, both ways, and the key stays here', async () => {
  const { body: call } = await agent('session', { kind: 'call' });
  for (const ticket of [undefined, 'guessed', mcpToken('mine')]) assert.equal(await connect(call.ws_url, ticket), 401);
  assert.equal(opened.length, 0);

  const upstream = once(sockets, 'connection');
  const ws = await connect(call.ws_url, call.client_secret);
  const [there] = await upstream;
  assert.deepEqual(opened, ['Bearer test-openai-key']);
  ws.send('{"type":"session.start"}');
  const [sent, binary] = await once(there, 'message');
  assert.deepEqual([String(sent), binary], ['{"type":"session.start"}', false]);
  there.send('{"type":"session.started"}');
  assert.equal(String((await once(ws, 'message'))[0]), '{"type":"session.started"}');
  assert.equal(await connect(call.ws_url, call.client_secret), 401, 'used');

  // The Agent's process is killed: OpenAI's session, which costs by the second, ends too.
  const ended = once(there, 'close');
  ws.terminate();
  await ended;

  const { body: again } = await agent('secret', { call_id: call.call_id });
  const next = once(sockets, 'connection');
  const back = await connect(call.ws_url, again.client_secret);
  const closed = once(back, 'close');
  (await next)[0].close(1000);
  assert.equal((await closed)[0], 1000);
});

test('OpenAI refuses: the Agent hears of it at once', async () => {
  refusal = '403 Forbidden';
  const { body: call } = await agent('session', { kind: 'call' });
  assert.equal(await connect(call.ws_url, call.client_secret), 502);
  refusal = null;
  assert.ok(logged.some((line) => line.includes('GPT-Live refused')));
  assert.doesNotMatch(logged.join('\n'), /test-openai-key/);
});

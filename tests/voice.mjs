// Offline, against the built server: the voice settings' list and preview, and dictation. Calls: calls.mjs, call-browser.mjs.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Hono } from 'hono';

Object.assign(process.env, { DB_PATH: ':memory:', SESSION_SECRET: 'voice-test', XAI_API_KEY: 'test-xai-key', HQ_LOCAL_ENGINES: '0' });
const asked = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const { pathname } = new URL(request.url);
  assert.equal(request.headers.get('authorization'), 'Bearer test-xai-key');
  asked.push([pathname, pathname === '/v1/stt' ? [...(await request.formData()).entries()].map(([k, v]) => [k, typeof v === 'string' ? v : 'file']) : request.body && await request.json()]);
  if (pathname === '/v1/tts/voices') return Response.json({ voices: [{ voice_id: 'luna', name: 'Luna' }] });
  if (pathname === '/v1/tts') return new Response('mp3');
  if (pathname === '/v1/stt') return Response.json({ text: ' salut ' });
  assert.fail(`Unexpected request ${request.url}`);
};
after(() => { globalThis.fetch = realFetch; });

const { db } = await import('../server/dist/db.js');
const { api } = await import('../server/dist/routes.js');
db.exec(`
  INSERT INTO users (id, email, name, created_at) VALUES ('owner', 'owner@example.test', 'Jo', 0), ('other', 'other@example.test', 'Al', 0);
  INSERT INTO auth_sessions (token, user_id, created_at, expires_at) VALUES ('browser', 'owner', 0, 9999999999999);
  INSERT INTO bots (id, user_id, name, instructions, created_at, updated_at) VALUES ('mine', 'owner', 'Trevor', '', 0, 0), ('theirs', 'other', 'Sam', '', 0, 0);
`);
const app = new Hono().route('/api', api);
const send = (path, body) => app.request(`/api/voice${path}`, {
  method: 'POST', body: body instanceof FormData ? body : JSON.stringify(body),
  headers: { cookie: 'bothq_session=browser', ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }) },
});

test('voices are listed and previewed as mp3', async () => {
  const options = await (await app.request('/api/voice/options', { headers: { cookie: 'bothq_session=browser' } })).json();
  const [xai, live] = options.providers;
  assert.deepEqual([xai.id, xai.available, xai.previews, xai.voices], ['xai', true, true, [{ id: 'luna', name: 'Luna' }]]);
  assert.deepEqual([live.id, live.available, live.voices], ['gpt-live', false, []]);
  const sample = await send('/preview', { botId: 'mine' });
  assert.equal(sample.headers.get('Content-Type'), 'audio/mpeg');
  assert.equal(await sample.text(), 'mp3');
  assert.deepEqual(asked.at(-1), ['/v1/tts', { text: "Hi, I'm Trevor. This is how I'll sound when we talk.", voice_id: 'luna', language: 'auto', speed: 1, output_format: { codec: 'mp3', sample_rate: 24000 } }]);
  assert.equal((await send('/preview', { botId: 'theirs' })).status, 404);
});

test('dictation comes back as text', async () => {
  const form = new FormData();
  form.append('language', 'fr');
  form.append('botId', 'mine');
  form.append('file', new Blob([Buffer.alloc(400)]), 'dictation.webm');
  assert.deepEqual(await (await send('/stt', form)).json(), { text: 'salut' });
  assert.deepEqual(asked.at(-1)[1].map(([k]) => k), ['model', 'language', 'file']);
});

test('the browser no longer opens a voice session of its own', async () => {
  for (const path of ['/session', '/tool', '/end']) assert.equal((await send(path, { botId: 'mine' })).status, 404);
});

test('a voice without a key on this server cannot be chosen', async () => {
  const patch = (body) => app.request('/api/bots/mine', { method: 'PATCH', headers: { cookie: 'bothq_session=browser', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  for (const body of [{ voiceProvider: 'gpt-live' }, { voiceProvider: 'nobody' }, { voiceModel: 'gpt-live-1.2' }]) assert.equal((await patch(body)).status, 400);
  assert.equal(db.prepare("SELECT voice_provider FROM bots WHERE id='mine'").get().voice_provider, 'xai');
});

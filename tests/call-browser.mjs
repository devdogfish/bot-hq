// A call in a real browser over a real LiveKit server. Quantself and the Agent are stand-ins: the first makes rooms and
// tokens, the second is a page that joins as the Agent and plays a tone. Needs `livekit-server` (brew install livekit).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as tcp } from 'node:net';
import { createInterface } from 'node:readline';
import { after, afterEach, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { chromium } from 'playwright';

const KEY = 'test', SECRET = 'a-secret-for-this-test-only-32-chars';
const HQ_KEY = 'bot-hq-calls-key';
const started = [];
let livekit, rooms, origin, browser, context, page, agentUrl;
/** What Bot HQ asked Quantself, and the rooms it was given. */
const calls = [], ended = [];
let refuse = null;

const freePort = async () => {
  const server = tcp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  return port;
};
const tokenFor = (room, identity, attributes) => {
  const token = new AccessToken(KEY, SECRET, { identity, attributes });
  token.addGrant({ roomJoin: true, room, canUpdateOwnMetadata: true });
  return token.toJwt();
};
async function until(what, condition, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await delay(25)) if (await condition()) return;
  assert.fail(`Timed out: ${what}`);
}

/** Quantself's agent-calls operation, and the page the Agent runs in. */
const quantself = createServer(async (request, response) => {
  if (request.url === '/agent') return response.setHeader('Content-Type', 'text/html').end('<script src="/livekit.js"></script>');
  if (request.url === '/livekit.js') return response.end(readFileSync(new URL('../node_modules/livekit-client/dist/livekit-client.umd.js', import.meta.url)));
  let body = '';
  for await (const chunk of request) body += chunk;
  body = JSON.parse(body);
  assert.equal(request.headers['x-api-key'], HQ_KEY);
  const end = request.url.match(/^\/api\/v1\/agent-calls\/(.+)\/end$/)?.[1];
  if (end) {
    ended.push({ id: end, ...body });
    await rooms.deleteRoom(calls.find((call) => call.id === end).room).catch(() => {});
    return response.writeHead(204).end();
  }
  assert.equal(request.url, '/api/v1/agent-calls');
  if (refuse) return response.writeHead(refuse.status).end(JSON.stringify({ message: refuse.message }));
  const call = { id: `voice-${randomUUID()}`, room: `qs-${body.agent}-${randomUUID().replaceAll('-', '')}` };
  await rooms.createRoom({ name: call.room, emptyTimeout: 30, departureTimeout: 20 });
  calls.push(call);
  response.end(JSON.stringify({ id: call.id, url: livekit, token: await tokenFor(call.room, 'owner'), agent: `bot-${body.agent}`, agentName: 'Trevor' }));
});

before(async () => {
  const [port, udp] = [await freePort(), await freePort()];
  livekit = `ws://127.0.0.1:${port}`;
  rooms = new RoomServiceClient(`http://127.0.0.1:${port}`, KEY, SECRET);
  started.push(spawn('livekit-server', ['--config-body', JSON.stringify({
    port, bind_addresses: ['127.0.0.1'], keys: { [KEY]: SECRET }, room: { auto_create: false }, logging: { level: 'error' },
    rtc: { udp_port: udp, tcp_port: 0, use_external_ip: false, enable_loopback_candidate: true },
  })], { stdio: 'inherit' }));
  quantself.listen(0, '127.0.0.1');
  await once(quantself, 'listening');
  const quantselfUrl = `http://127.0.0.1:${quantself.address().port}`;
  agentUrl = `${quantselfUrl}/agent`;

  const hqPort = await freePort();
  const hq = spawn(process.execPath, ['server/dist/index.js'], {
    env: {
      ...process.env, PORT: String(hqPort), HQ_HOST: '127.0.0.1', APP_URL: `http://127.0.0.1:${hqPort}`, SESSION_SECRET: 'call-browser', DEV_LOGIN: '1',
      DB_PATH: ':memory:', PRIMARY_BOT_NAME: 'Trevor', PRIMARY_BOT_LABEL: '', ALLOWED_EMAILS: '', HQ_LOCAL_ENGINES: '0',
      BOTHQ_NO_SCHEDULER: '1', HQ_CALLS_URL: quantselfUrl, HQ_CALLS_KEY: HQ_KEY,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  started.push(hq);
  for await (const line of createInterface({ input: hq.stdout })) {
    const at = line.match(/\[bothq\] server on http:\/\/localhost:(\d+)/)?.[1];
    if (at) { origin = `http://127.0.0.1:${at}`; break; }
  }
  await until('LiveKit is up', () => fetch(`http://127.0.0.1:${port}`).then((r) => r.ok, () => false));

  browser = await chromium.launch({
    executablePath: process.env.HQ_TEST_CHROMIUM || undefined,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  assert.equal((await context.request.post(`${origin}/api/auth/dev`, { data: { email: 'call-browser@example.test' } })).status(), 200);
});
after(async () => {
  await browser?.close();
  quantself.close();
  for (const process of started) process.kill();
});
afterEach(async () => {
  await page?.close();
  refuse = null;
  for (const call of calls) await rooms.deleteRoom(call.room).catch(() => {});
});

const card = () => page.locator('.vcard');
/** Presses the call button in the chat; the call Quantself made for it. */
async function press() {
  page = await context.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(origin);
  const count = calls.length;
  await page.getByRole('button', { name: 'Call Trevor', exact: true }).click();
  if (!refuse) await until('Quantself was asked for a call', () => calls.length > count);
  return calls.at(-1);
}
/** The Agent joins, plays a tone and says it is speaking. */
async function agentJoins(call, attributes) {
  const agent = await context.newPage();
  await agent.goto(agentUrl);
  await agent.evaluate(async ([url, token]) => {
    const room = window.room = new LivekitClient.Room();
    room.on('disconnected', (reason) => { window.gone = LivekitClient.DisconnectReason[reason]; });
    room.on('trackSubscribed', (track) => { window.hears = track.kind; });
    await room.connect(url, token);
    const audio = new AudioContext(), tone = audio.createOscillator(), out = audio.createMediaStreamDestination();
    tone.connect(out); tone.start();
    await room.localParticipant.publishTrack(out.stream.getAudioTracks()[0], { source: 'microphone' });
    await room.localParticipant.setAttributes({ 'lk.agent.state': 'speaking' });
  }, [livekit, await tokenFor(call.room, 'bot-trevor', attributes)]);
  return agent;
}
const gone = (agent) => until('the Agent’s side is out of the room', () => agent.evaluate(() => window.gone)).then(() => agent.evaluate(() => window.gone));

test('health says that work from a meeting is held, for Quantself’s install guard', async () => {
  assert.equal((await fetch(`${origin}/api/health`).then((r) => r.json())).holdsMeetingWork, true);
});

test('the LiveKit library is loaded before the call button is pressed', { timeout: 20_000 }, async () => {
  page = await context.newPage();
  const library = page.waitForResponse((response) => /\/livekit-client[^/]*\.js$/.test(response.url()), { timeout: 8000 });
  await page.goto(origin);
  await page.getByRole('button', { name: 'Call Trevor', exact: true }).waitFor();
  assert.ok((await library).ok());
});

test('a call is heard on both sides, mutes, and hanging up ends it for both', { timeout: 40_000 }, async () => {
  const call = await press();
  assert.match(await card().textContent(), /Connecting/);
  const agent = await agentJoins(call);
  await card().getByText(/^0:0\d$/).waitFor();
  await until('the Owner is heard', () => agent.evaluate(() => window.hears === 'audio'));
  await until('the Agent’s sound plays', () => page.evaluate(() =>
    [...document.querySelectorAll('audio')].some((el) => !el.paused && el.srcObject?.active && !el.muted && el.currentTime > 0)));
  await until('the avatar moves with the voice', () => page.evaluate(() =>
    Number(document.querySelector('.vcard__avatar').style.getPropertyValue('--out')) > 0.02));

  const ownerMuted = () => agent.evaluate(() => [...room.remoteParticipants.values()][0].getTrackPublication('microphone').isMuted);
  await card().getByRole('button', { name: 'Mute', exact: true }).click();
  await until('the Owner is muted for the Agent', ownerMuted);
  await card().getByRole('button', { name: 'Unmute' }).click();
  await until('and heard again', async () => !await ownerMuted());
  await card().getByRole('button', { name: 'Turn speaker off' }).click();
  await until('the speaker is off', () => page.evaluate(() => [...document.querySelectorAll('audio')].every((el) => el.muted)));

  await card().getByRole('button', { name: 'End call' }).click();
  await card().waitFor({ state: 'hidden' });
  assert.equal(await gone(agent), 'ROOM_DELETED');
  await until('the report is in', () => ended.some((e) => e.id === call.id));
  const report = ended.filter((e) => e.id === call.id);
  assert.equal(report.length, 1);
  assert.equal(report[0].endedBy, 'owner');
  assert.deepEqual(Object.keys(report[0].steps).sort(), ['agentIn', 'answered', 'connected', 'ended', 'firstWord']);
});

/** Safari on an iPhone: it asks for the microphone on every visit, and plays nothing until it may. */
async function askingBrowser() {
  page = await context.newPage();
  page.setDefaultTimeout(8000);
  await page.addInitScript(() => {
    navigator.permissions.query = async () => ({ state: 'prompt' });
    const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices), play = HTMLMediaElement.prototype.play;
    const answer = new Promise((resolve) => { window.answer = resolve; });
    navigator.mediaDevices.getUserMedia = async (wanted) => { if (await answer) return open(wanted); throw new DOMException('no', 'NotAllowedError'); };
    HTMLMediaElement.prototype.play = function () { return window.silent ? Promise.reject(new DOMException('no', 'NotAllowedError')) : play.call(this); };
  });
  await page.goto(origin);
  await page.getByRole('button', { name: 'Call Trevor', exact: true }).click();
  await card().getByText(/Connecting/).waitFor();
  await delay(500);
}
const plays = () => page.evaluate(() => [...document.querySelectorAll('audio')].some((el) => !el.paused && el.srcObject?.active && !el.muted && el.currentTime > 0));

test('nobody is called before the microphone is allowed; refused, the call says so and nobody was disturbed', { timeout: 40_000 }, async () => {
  const before = calls.length;
  await askingBrowser();
  assert.equal(calls.length, before);
  await page.evaluate(() => window.answer(false));
  await card().getByText(/Microphone access was blocked/).waitFor();
  assert.equal(calls.length, before);
  await page.close();

  // Hung up while the browser asks: a yes after that calls nobody either
  await askingBrowser();
  await card().getByRole('button', { name: 'End call' }).click();
  await page.evaluate(() => window.answer(true));
  await delay(500);
  assert.equal(calls.length, before);
  await page.close();

  await askingBrowser();
  await page.evaluate(() => window.answer(true));
  await until('the Agent is called', () => calls.length === before + 1);
  await agentJoins(calls.at(-1));
  await until('its voice plays without another press', plays);
  await card().getByRole('button', { name: 'Turn speaker off' }).waitFor();
});

test('a browser that plays no sound shows the speaker as off, and one press on it brings the voice', { timeout: 40_000 }, async () => {
  const before = calls.length;
  await askingBrowser();
  await page.evaluate(() => { window.silent = true; window.answer(true); });
  await until('the Agent is called', () => calls.length > before);
  await agentJoins(calls.at(-1));
  await card().getByRole('button', { name: 'Turn speaker on' }).waitFor();
  await page.evaluate(() => { window.silent = false; });
  await card().getByRole('button', { name: 'Turn speaker on' }).click();
  await until('it plays', plays);
  await card().getByRole('button', { name: 'Turn speaker off' }).waitFor();
});

test('a goodbye ends it on this side too, without an error', { timeout: 40_000 }, async () => {
  const call = await press();
  const agent = await agentJoins(call, { 'lk.agent.state': 'speaking' }); // it can be talking before this side sees it
  await card().getByText(/^0:0\d$/).waitFor();
  await agent.evaluate(() => room.localParticipant.setAttributes({ 'bot.end': 'goodbye' }));
  const at = Date.now();
  await rooms.deleteRoom(call.room);
  await card().waitFor({ state: 'hidden' });
  assert.ok(Date.now() - at < 1500, 'at once');
  assert.equal(await gone(agent), 'ROOM_DELETED');
  await until('the report is in', () => ended.some((e) => e.id === call.id && e.endedBy === 'goodbye'));
  const { steps } = ended.find((e) => e.id === call.id);
  assert.ok(steps.firstWord - steps.agentIn < 20, `first word counted as heard: ${JSON.stringify(steps)}`);
});

test('an Agent that never comes, crashes or can’t be called says so, and leaves no room open', { timeout: 60_000 }, async () => {
  const open = async (call) => (await rooms.listRooms([call.room])).length;
  let call = await press();
  await card().getByText('No answer').waitFor({ timeout: 12_000 });
  await until('the room is gone', async () => !await open(call));
  await page.close();

  call = await press();
  const agent = await agentJoins(call);
  await card().getByText(/^0:0\d$/).waitFor();
  await agent.evaluate(() => room.disconnect());
  await card().getByText('The Agent dropped out of the call').waitFor();
  await until('the room is gone', async () => !await open(call));
  await page.close();

  refuse = { status: 409, message: 'Quantself is already calling Trevor from another window or device.' };
  await press();
  await card().getByText(/already calling Trevor/).waitFor();
});

test('closing the page ends the call for the Agent at once', { timeout: 40_000 }, async () => {
  const call = await press();
  const agent = await agentJoins(call);
  await card().getByText(/^0:0\d$/).waitFor();
  await page.goto('about:blank');
  assert.equal(await gone(agent), 'ROOM_DELETED');
});

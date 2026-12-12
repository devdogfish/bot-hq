// Offline: node --import tsx --test tests/voice-call.mjs
// Live xAI smoke: node tests/voice-call.mjs <outDir> <throwawayBotId>
if (process.argv[3]) await import('./voice-call-live.mjs');
else {
  const { default: assert } = await import('node:assert/strict');
  const { after, test } = await import('node:test');
  const { setTimeout: delay } = await import('node:timers/promises');
  const { Hono } = await import('hono');

  const realFetch = globalThis.fetch;
  const http = { fetch: (input) => assert.fail(`Unhandled test fetch: ${input}`) };
  // Install before import so the summary SDK also captures the fake fetch.
  globalThis.fetch = (...args) => http.fetch(...args);
  after(() => { globalThis.fetch = realFetch; });

  Object.assign(process.env, {
    DB_PATH: ':memory:', SESSION_SECRET: 'voice-test', XAI_API_KEY: 'test-xai-key',
    HQ_LOCAL_ENGINES: '1', HERMES_HOME_PRIMARY: '/nonexistent/voice-test-home',
    HERMES_URL: 'https://hermes.voice.test', HERMES_KEY: 'test-hermes-key',
  });
  const { env } = await import('../server/src/env.ts');
  const { db } = await import('../server/src/db.ts');
  const { api } = await import('../server/src/routes.ts');
  const { initRooms } = await import('../server/src/agent/rooms.ts');
  const { initSubagents } = await import('../server/src/agent/subagents.ts');
  const { listRows } = await import('../server/src/store.ts');
  const { hub } = await import('../server/src/lib/hub.ts');
  const { VOICE_TOOLS } = await import('../server/src/voice/tools.ts');
  const { useStore } = await import('../web/src/store.ts');
  const { startCall, endCall, useVoice, toggleMute } = await import('../web/src/voice/call.ts');
  const { voiceApi } = await import('../web/src/voice/api.ts');

  initSubagents();
  initRooms();
  const app = new Hono().route('/api', api);
  db.exec(`
    INSERT INTO users (id, email, name, created_at)
      VALUES ('owner', 'owner@example.test', 'Jo Tester', 0), ('other', 'other@example.test', 'Other User', 0);
    INSERT INTO auth_sessions (token, user_id, created_at, expires_at)
      VALUES ('voice-test', 'owner', 0, 9999999999999), ('other-session', 'other', 0, 9999999999999);
    INSERT INTO bots (id, user_id, name, instructions, created_at, updated_at, engine)
      VALUES ('xai-bot', 'owner', 'Default', 'Default-only prompt', 0, 0, 'primary'),
        ('other-bot', 'other', 'Other bot', 'Other-owner prompt', 0, 0, 'primary');
  `);
  const cookie = 'bothq_session=voice-test';
  const pcm = Buffer.alloc(24).toString('base64');

  function request(path, method = 'GET', data, sessionCookie = cookie) {
    return app.request(path, {
      method, headers: { cookie: sessionCookie, 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  }

  function fakeHttp(t) {
    const calls = [];
    t.mock.method(http, 'fetch', async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, 'https://app.voice.test');
      if (url.host === 'app.voice.test') {
        calls.push({ url, method: init?.method, body: init?.body });
        const headers = new Headers(init?.headers);
        headers.set('cookie', cookie);
        return app.request(url, { ...init, headers });
      }
      const req = new Request(input, init);
      calls.push({ url, method: req.method, body: await req.clone().text() });
      switch (url.host) {
        case 'api.x.ai':
          assert.equal(req.headers.get('authorization'), 'Bearer test-xai-key');
          switch (url.pathname) {
            case '/v1/tts/voices':
              return Response.json({ voices: [{ voice_id: 'luna', name: 'Luna' }] });
            case '/v1/realtime/client_secrets':
              assert.deepEqual(await req.json(), { expires_after: { seconds: 300 } });
              return Response.json({ value: 'ephemeral-xai', expires_at: Math.floor(Date.now() / 1000) + 300 });
            case '/v1/tts':
              assert.deepEqual(await req.json(), {
                text: "Hi, I'm Default. This is how I'll sound when we talk.",
                voice_id: 'luna', language: 'auto', speed: 1, output_format: { codec: 'pcm', sample_rate: 24000 },
              });
              return new Response(Buffer.alloc(24));
            case '/v1/stt': {
              const form = await req.formData();
              assert.deepEqual([...form.keys()], ['model', 'language', 'file']);
              assert.equal(form.get('language'), 'fr');
              return Response.json({ text: ' salut ' });
            }
            case '/v1/responses':
              return Response.json({ object: 'response', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Talked on a call.' }] }] });
          }
          break;
        case 'hermes.voice.test': {
          const { input: prompt } = await req.json();
          assert.match(prompt, /\[Voice call: Jo asked/);
          assert.match(prompt, /Can you check the weather\?/);
          return new Response('event: run.completed\ndata: {"output":"It is sunny."}\n\n', {
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
      }
      assert.fail(`Unexpected fetch ${req.method} ${url}`);
    });
    return calls;
  }

  function fakeBrowser(t) {
    const socket = [];
    const playback = [];
    const mic = { enabled: true, stop() {} };
    let worklet;
    class FakeSocket {
      static OPEN = 1;
      readyState = 0;
      sent = [];
      constructor(url, protocols) { Object.assign(this, { url, protocols }); socket.push(this); }
      open() { this.readyState = FakeSocket.OPEN; this.onopen(); }
      send(data) { this.sent.push(JSON.parse(data)); }
      receive(event) { this.onmessage({ data: JSON.stringify(event) }); }
      close() { this.readyState = 3; this.onclose({ reason: '' }); }
    }
    class FakeWorklet {
      port = {};
      constructor() { worklet = this; }
      connect(node) { return node; }
      disconnect() {}
    }
    class FakeContext {
      state = 'running';
      currentTime = 0;
      audioWorklet = { addModule: async () => {} };
      resume = async () => {};
      close = async () => {};
      createGain() { return { gain: {}, connect: (node) => node, disconnect() {} }; }
      createAnalyser() { return this.createGain(); }
      createMediaStreamSource() { return this.createGain(); }
      createBuffer(_, length, rate) {
        return { rate, duration: length / rate, getChannelData: () => new Float32Array(length) };
      }
      createBufferSource() {
        return {
          connect() {},
          start() { playback.push(this); },
          stop() { this.stopped = true; },
        };
      }
    }
    const globals = {
      WebSocket: FakeSocket,
      window: Object.assign(new EventTarget(), { AudioContext: FakeContext }),
      AudioWorkletNode: FakeWorklet,
      navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [mic], getAudioTracks: () => [mic] }) } },
    };
    for (const [key, value] of Object.entries(globals)) {
      const previous = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, { value, configurable: true });
      t.after(() => {
        if (previous) Object.defineProperty(globalThis, key, previous);
        else delete globalThis[key];
      });
    }
    return {
      socket, playback, mic,
      capture: () => worklet.port.onmessage({ data: { pcm: new Int16Array(960).buffer, level: 0.6 } }),
    };
  }

  async function until(predicate, message) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const result = predicate();
      if (result) return result;
      await delay(20);
    }
    assert.fail(message);
  }

  test('voice options list the xAI voices and preview and dictation use xAI', async (t) => {
    fakeHttp(t);
    const options = await (await request('/api/voice/options')).json();
    assert.deepEqual(options.voices, [{ id: 'luna', name: 'Luna' }]);
    assert.equal((await voiceApi.preview({ botId: 'xai-bot' })).length, 12);
    await db.prepare("UPDATE bots SET voice_language='fr' WHERE id='xai-bot'").run();
    assert.equal(await voiceApi.transcribe(new Blob([Buffer.alloc(400)]), 'fr', 'xai-bot'), 'salut');
    assert.equal((await request('/api/voice/session', 'POST', { botId: 'other-bot' })).status, 404);
  });

  test('xAI still greets, streams PCM, interrupts and batches tool results', async (t) => {
    const calls = fakeHttp(t);
    const browser = fakeBrowser(t);
    t.after(endCall);
    startCall('xai-bot');
    const ws = await until(() => browser.socket[0], 'xAI socket did not open');
    assert.match(ws.url, /^wss:\/\/api\.x\.ai\/v1\/realtime/);
    assert.deepEqual(ws.protocols, ['xai-client-secret.ephemeral-xai']);
    ws.open();
    assert.equal(ws.sent[0].type, 'session.update');
    assert.equal(ws.sent[0].session.voice, 'luna');
    assert.deepEqual(ws.sent[0].session.tools, VOICE_TOOLS);
    ws.receive({ type: 'session.updated' });
    assert.deepEqual(ws.sent.at(-1), { type: 'response.create' });
    browser.capture();
    assert.equal(ws.sent.at(-1).type, 'input_audio_buffer.append');
    assert.equal(Buffer.from(ws.sent.at(-1).audio, 'base64').length, 1920);
    toggleMute();
    assert.deepEqual(ws.sent.at(-1), { type: 'input_audio_buffer.clear' });
    toggleMute();

    ws.receive({ type: 'response.created', response: { id: 'greeting' } });
    const audio = { type: 'response.output_audio.delta', response_id: 'greeting', delta: pcm };
    ws.receive(audio);
    assert.equal(browser.playback[0].buffer.rate, 24000);
    ws.receive({ type: 'input_audio_buffer.speech_started' });
    assert.deepEqual(ws.sent.at(-1), { type: 'response.cancel' });
    assert.equal(browser.playback[0].stopped, true);
    ws.receive(audio);
    assert.equal(browser.playback.length, 1);
    ws.receive({ type: 'input_audio_buffer.speech_stopped' });

    const tool = { call_id: 'read', name: 'peek_activity', arguments: '{}' };
    ws.receive({ type: 'response.function_call_arguments.done', ...tool });
    ws.receive({ type: 'response.done', response: { output: [
      { type: 'function_call', ...tool },
      { type: 'function_call', call_id: 'recall', name: 'recall_text_messages', arguments: '{}' },
    ] } });
    await until(() => ws.sent.filter((ev) => ev.type === 'response.create').length === 2, 'xAI did not continue after batched tools');
    assert.deepEqual(ws.sent.slice(-3).map((ev) => ev.item?.call_id ?? ev.type), ['read', 'recall', 'response.create']);
    assert.equal(calls.filter((call) => call.url.pathname === '/api/voice/tool').length, 2);
    endCall();
    await until(() => listRows('xai-bot').find((row) => row.body.call?.phase === 'ended'), 'No xAI call record');
  });
}

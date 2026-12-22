import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';

Object.assign(process.env, { DB_PATH: ':memory:', SESSION_SECRET: 'screen-release-test', HQ_LOCAL_ENGINES: '0' });
const { db } = await import('../server/dist/db.js');
const { releaseScreen } = await import('../server/dist/vnc.js');
const { vncAuthResponse } = await import('@quantself/agent-screen/desktop/relay');

const challenge = Uint8Array.from({ length: 16 }, (_, i) => i);
/** The bridge's side of `?mode=release`. */
async function bridge(password) {
  const seen = [];
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1', handleProtocols: () => 'binary' });
  await new Promise((r) => server.once('listening', r));
  server.on('connection', (ws, req) => {
    let step = 0;
    ws.send(Buffer.from('RFB 003.008\n'));
    ws.on('message', (data) => {
      step += 1;
      if (step === 1) ws.send(Uint8Array.of(1, 2));
      if (step === 2) ws.send(challenge);
      if (step === 3) {
        if (!data.equals(Buffer.from(vncAuthResponse(password, challenge)))) return ws.close(1011, 'wrong password');
        ws.send(new Uint8Array(4));
      }
      if (step === 4) { seen.push(req.url); ws.close(1000); }
    });
  });
  return { server, seen, url: `ws://127.0.0.1:${server.address().port}/stacy` };
}

test('Return control reaches the screen bridge with the screen password', async () => {
  const { server, seen, url } = await bridge('abcd1234');
  db.exec(`INSERT INTO users (id, email, name, created_at) VALUES ('owner', 'owner@example.test', 'Owner', 0);
    INSERT INTO bots (id, user_id, name, created_at, updated_at) VALUES ('stacy', 'owner', 'Stacy', 0, 0), ('none', 'owner', 'None', 0, 0)`);
  const screen = db.prepare('UPDATE bots SET websockify_url=?, vnc_password=? WHERE id=?');
  screen.run(url, 'abcd1234', 'stacy');
  assert.equal(await releaseScreen('owner', 'stacy'), true);
  assert.deepEqual(seen, ['/stacy?mode=release']);
  screen.run(url, 'wrong123', 'stacy');
  assert.equal(await releaseScreen('owner', 'stacy'), false);
  server.close();
  screen.run('ws://127.0.0.1:1/stacy', 'abcd1234', 'stacy');
  assert.equal(await releaseScreen('owner', 'stacy'), false, 'an unreachable screen does not fail the hand-back');
  assert.equal(await releaseScreen('owner', 'none'), false);
});

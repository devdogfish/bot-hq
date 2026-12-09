import type { IncomingMessage, Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { createDesktopRelay, type UpstreamSocket } from '@quantself/agent-screen/desktop/relay';
import { db } from './db.js';
import { userFromCookieHeader } from './lib/auth.js';
import { screenFor } from './computer.js';
import { env } from './env.js';
import { hub } from './lib/hub.js';

/**
 * VNC relay: browser <-> our server <-> the Agent’s websockify.
 * The RFB handshake, the watch-mode input filter and the piping live in
 * @quantself/agent-screen; this file only authorizes the upgrade and finds the screen.
 */

type Agent = { userId: string; botId: string };

const relay = createDesktopRelay<IncomingMessage, Agent>({
  authorize(req) {
    const url = new URL(req.url ?? '/', 'http://x');
    const m = url.pathname.match(/^\/api\/bots\/([^/]+)\/screen$/);
    if (!m) return null;
    const user = userFromCookieHeader(req.headers.cookie);
    const bot = user ? (db.prepare('SELECT id FROM bots WHERE id=? AND user_id=?').get(m[1], user.id) as { id: string } | undefined) : undefined;
    const origin = req.headers.origin;
    if (!user || !bot || (origin && origin !== new URL(env.appUrl).origin)) return null;
    return { agent: { userId: user.id, botId: bot.id }, mode: url.searchParams.get('mode') === 'control' ? 'control' : 'watch' };
  },
  resolveScreen({ userId, botId }) {
    const screen = screenFor(userId, botId);
    if (!screen) return null;
    return {
      url: screen.url,
      password: screen.password,
      // A new screen revision (password or URL change) ends the session.
      watch: (end) => hub.subscribe(userId, (ev) => {
        if (ev.type === 'computer' && !ev.state.screens.some((s) => s.botId === botId && s.revision === screen.revision)) end();
      }),
    };
  },
  connect: (url) => new WebSocket(url, ['binary'], { handshakeTimeout: 8_000 }) as unknown as UpstreamSocket,
  log: (message) => console.warn('[vnc]', message),
});

export function attachVncRelay(server: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false) });

  server.on('upgrade', async (req: IncomingMessage, socket, head) => {
    if (!/^\/api\/bots\/[^/]+\/screen(\?|$)/.test(req.url ?? '')) return; // not ours
    const grant = await Promise.resolve().then(() => relay.authorize(req)).catch(() => null);
    if (!grant) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (client) => {
      const session = relay.serve({
        send: (data) => client.send(data),
        close: (code, reason) => client.close(code, reason),
        isOpen: () => client.readyState === WebSocket.OPEN,
      }, grant);
      client.on('message', (data: Buffer) => session.message(data));
      client.on('error', () => session.end(1011));
      client.on('close', () => session.closed());
    });
  });
}

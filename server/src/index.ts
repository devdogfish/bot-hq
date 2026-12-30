import { serve } from '@hono/node-server';
import { ensureMuseBot } from './agent/muse.js';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import { env, renamedEnv } from './env.js';
import { api } from './routes.js';
import { attachVncRelay } from './vnc.js';
import { initRoutines } from './routines.js';
import { initProactive } from './proactive.js';
import { initSubagents } from './agent/subagents.js';
import { initRooms } from './agent/rooms.js';
import { checkinsApi } from './routes-proactive.js';
import { roomsApi } from './routes-rooms.js';
import { anyBotBusy, enqueue, expireStaleApprovals } from './agent/loop.js';
import { desSelfTest } from '@quantself/agent-screen/desktop/relay';
import { configApi } from './routes-config.js';
import { secureInputApi } from './routes-secure-input.js';
import { mcpApi } from './mcp.js';
import { meetingApi } from './meeting/routes.js';
import { closeInterruptedMeetings } from './voice/index.js';
import { attachLiveRelay } from './voice/gpt-live.js';
import { hooksApi } from './routes-hooks.js';
import { officeApi } from './routes-office.js';
import { statusDoor } from './status-door.js';
import { resumeEventRoutines } from './events.js';
import { initEngines, syncPersona } from './engine.js';
import { emitBot } from './store.js';
import { syncedBotIds, syncProfile } from './telegram-profile.js';
import { agentHealthRoutes } from './agent-health.js';
import { startAgentGatewayMonitor } from './agent-gateway-monitor.js';

if (!desSelfTest()) throw new Error('DES self-test failed');
initSubagents();
initRooms();
// Approvals wait in memory; whatever was still open when the last process stopped can no longer be answered.
expireStaleApprovals();
closeInterruptedMeetings();

const app = new Hono();
// holdsMeetingWork: work asked for in a meeting waits for the Owner's yes (voice/index.ts, handOff). Quantself lets an Agent send
// without approval only while it reads this here (Quantself #2204).
// revision: the commit Ops built this from (ops.toml); null outside a release. busy: a release waits (deploy/ops/quiet.mjs).
app.get('/api/health', (c) => c.json({ ok: true, engine: 'hermes', holdsMeetingWork: true, revision: process.env.OPS_REVISION || null, busy: anyBotBusy() }));
app.route('/api/agent-health', agentHealthRoutes(env.agentHealthTargets));
// The app's tools for the agent engines (MCP).
app.route('/mcp', mcpApi);
app.route('/api/meeting', meetingApi);
app.route('/hooks', hooksApi);
app.route('/api/office', officeApi);
app.route('/api/checkins', checkinsApi);
app.route('/api/rooms', roomsApi);
app.route('/api', secureInputApi);
app.route('/api', api);
app.route('/api', configApi);
app.all('/api/*', (c) => c.json({ error: 'not found' }, 404));

// Serve the built web app in production.
const webDist = fileURLToPath(new URL('../../web/dist', import.meta.url));
if (fs.existsSync(webDist)) {
  // The page must be revalidated on every load so a deploy shows at once; the hashed bundles never change,
  // so they can be cached for good. Without this, browsers kept serving the previous release's page.
  app.use('/*', async (c, next) => {
    await next();
    if (c.req.path.startsWith('/api/') || c.req.path.startsWith('/hooks/')) return;
    if (c.req.path.startsWith('/assets/')) c.header('Cache-Control', 'public, max-age=31536000, immutable');
    else if (c.res.headers.get('content-type')?.includes('text/html')) c.header('Cache-Control', 'no-cache');
  });
  app.use('/*', serveStatic({ root: path.relative(process.cwd(), webDist) }));
  app.get('*', (c) => c.html(fs.readFileSync(path.join(webDist, 'index.html'), 'utf8')));
}

const server = serve({ fetch: app.fetch, port: env.port, hostname: env.host }, (info) => console.log(`[bothq] server on http://localhost:${info.port}`));
if (env.statusPort) serve({ fetch: statusDoor.fetch, port: env.statusPort, hostname: '127.0.0.1' });
attachVncRelay(server as unknown as Server);
attachLiveRelay(server as unknown as Server);
// Muse (Quantself ADR 0115): its Bot appears once Muse is configured.
try { ensureMuseBot(); } catch (e) { console.warn('[muse] could not add the Muse Bot', e); }
// BOTHQ_NO_SCHEDULER=1 (or the older GROKBOT_NO_SCHEDULER=1) for extra dev/test servers sharing a database copy.
const schedulerEnabled = renamedEnv('NO_SCHEDULER') !== '1';
if (schedulerEnabled) {
  initRoutines(enqueue);
  initProactive(enqueue);
} else console.log('[bothq] scheduler disabled (BOTHQ_NO_SCHEDULER=1)');
initEngines();
// Names and photos changed in Telegram arrive here; edits made here are also pushed at once (routes.ts).
const syncProfiles = () => {
  for (const id of syncedBotIds()) void syncProfile(id).then((changed) => { if (changed) { syncPersona(id); emitBot(id); } });
};
if (schedulerEnabled) { syncProfiles(); setInterval(syncProfiles, 60_000).unref(); }
// Recover accepted webhook work even when periodic scheduling is disabled.
resumeEventRoutines();
if (schedulerEnabled) startAgentGatewayMonitor();

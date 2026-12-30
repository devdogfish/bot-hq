# Where Bot HQ runs, and how it is released

Bot HQ runs on `services` (Atlas VM 3800). [Ops](https://github.com/devdogfish/ops) releases every push to `main`: it builds
the image, runs `deploy/ops/smoke.sh`, waits until no call and no Bot turn is running (`deploy/ops/quiet.mjs`), makes a
restore point and starts the new version (`ops.toml`). `/api/health` names the commit. `ops rollback bot-hq` goes back.

- **Settings** are held by Ops and listed by name in `ops.toml`. `SESSION_SECRET` signs the Agents' MCP credentials: never make a new one.
- **Data** lies in `/srv/ops/apps/bot-hq/data`. The server changes its own database when it starts. The five newest restore
  points are in `restore-points/` beside it, on the same disk; the backup is the nightly copy of the whole VM. To go back to
  one: stop Bot HQ, put it in the place of `grokbot.db`, delete `grokbot.db-wal` and `-shm`, start it.
- **The Tailscale node and Caddy** (`https://bots.girke.dev`) run beside it and no release touches them (Quantself,
  `scripts/infra/services/stacks/bot-hq`). If the node's container is ever recreated, Bot HQ has to be recreated too.
- **The Agents' listener**, port 8787 of the node, mounts only `/mcp` and `/api/meeting`. Repeating the path restores the
  prefix that Serve strips:

```sh
sudo tailscale serve --bg --https=8787 --set-path=/mcp http://127.0.0.1:18787/mcp
sudo tailscale serve --bg --https=8787 --set-path=/api/meeting http://127.0.0.1:18787/api/meeting
```

- **The status door**, the one route that the internet may reach once it is turned on: [status-door.md](status-door.md).
- **`vendor/`** holds the two `@quantself` packages, because the builder has no way to Quantself. For a new version put its
  file from `https://qs.girke.dev/api/packages/` there and change `package.json` and the lock file.

## Messages digest in routines

A routine prompt that contains `{{messages-digest}}` gets the Owner's daily Messages digest from Quantself (Quantself ADR 0084, #1256) in its place, fenced as untrusted data. Set `HQ_MESSAGES_DIGEST_URL` to the Quantself origin and `HQ_MESSAGES_DIGEST_KEY` to a Quantself key with only `messages:digest` access. Without a digest, or when Quantself fails, the routine runs with a one-line note and the service logs a warning. Trevor's end-of-day summary uses it; the Mail Clerk writes the digest after 5:45 p.m. Halifax, so that routine runs at 6:00 p.m.

## Voice calls

The call button asks Quantself for a LiveKit room (Quantself ADR 0173). Set `HQ_CALLS_URL` to the Quantself origin and `HQ_CALLS_KEY` to a Quantself key whose only permission is `agent-calls:write`. Only the Owner can make one, in Quantself's Settings: to an Agent, whoever starts a call with it is the Owner. The Owner's browser talks to the LiveKit server itself; Bot HQ's server never does. Without the two settings the button answers "Calls are not set up."

A Bot speaks with xAI (`XAI_API_KEY`) or, chosen in its voice settings, with GPT-Live. That needs `HQ_GPT_LIVE_KEY`: a project key of a paid OpenAI account whose permissions include Live sessions. The Agents reach GPT-Live through this server (`/api/meeting/live/sessions` on their listener) and never see the key.

The same key speaks Trevor's announcements in the office (`POST /api/office/announcement`, `server/src/voice/announcement.ts`): one session of some seconds for each release that an open office page is about to play. The app's name, whether the release worked, one fact about it and, when that fact is the change, the titles of its commits go to OpenAI.

## Monitor Agent gateways

`HQ_AGENT_HEALTH_TARGETS` holds comma-separated `name=tailnet-ipv4` entries; only addresses in `100.64.0.0/10`, asked on port
8642. Uptime Kuma asks `https://bot-hq.tail555ca5.ts.net/api/agent-health/<name>` every minute (`bots.girke.dev` refuses
tagged nodes such as Kuma). It answers 503 when the Agent's gateway is unhealthy and 404 for a name that is not set.

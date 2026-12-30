# The status door: a Bot on somebody else's computer

A Hermes Agent on a computer outside the tailnet can tell Bot HQ that it works, so that the office shows it (devdogfish/office#35). It says "working" or not and since when, never what or for whom. It is no Bot of Bot HQ: `status_bots` holds a name and the hash of a key, and nothing else here knows of it (`server/src/status-door.ts`).

- **One route.** `POST /bot-status` on a loopback listener of its own (port 18788, `HQ_STATUS_PORT`), which has no other route. Funnel leads the internet to it and to nothing else.
- **One key per Bot**, made on its computer. Only its SHA-256 comes here. It reports for that Bot and is worth nothing on any other route; the Agents' MCP tokens are worth nothing on this one.
- **Limits:** 90 requests a minute for each key, and 90 for all without one; 128 bytes; exactly `state` (`"working"` or `null`) and `since`, which is put between a day ago and now. Every answer is empty.
- **Silence:** "working" is forgotten after 12 seconds, "not working" after 90. Then the Bot leaves the office's list and the office says that it cannot tell.

**On since 2026-12-30.** Funnel's setting lies in the node's state (`/srv/bot-hq/ts-state` on `services`), so it comes back after a restart as it is; `funnel status` below shows all of it. Proven that day from outside: 401 without a key, 404 on every other path, method and trick with `..` or encoded slashes, and no other port answers. On the other computer the reporter takes 21 MB and 0.2 % of a core.

## Turn it on

1. **Tailnet policy** (Access controls; the Owner approves it): `nodeAttrs`: `{"target": ["tag:bot-hq"], "attr": ["funnel"]}`. By itself it opens nothing, but from then on this node may open its ports 443, 8443 and 10000 to the internet.
2. **Funnel**, on `services`, with this path and no other. Repeating the path restores what Funnel strips:

```sh
sudo docker exec bot-hq-ts-1 tailscale funnel --bg --https=8443 --set-path=/bot-status http://127.0.0.1:18788/bot-status
sudo docker exec bot-hq-ts-1 tailscale funnel status   # Funnel on :8443 with /bot-status alone; :8787 stays "tailnet only"
```

3. **Prove it from outside the tailnet:** `POST https://bot-hq.tail555ca5.ts.net:8443/bot-status` answers 401; `/`, `/api/health`, `/mcp/x` and `/bot-status/x` on 8443 answer 404; 443 and 8787 do not answer.
4. **The other computer** (root's Hermes, supervisord, `python3`): `/opt/bot-status`, mode 700, with [`reporter.py`](../deploy/status-door/reporter.py) and `door.json`, mode 600: `{"url": "https://bot-hq.tail555ca5.ts.net:8443/bot-status", "key": "…"}`. Make the key there (`secrets.token_urlsafe(32)`), print only its SHA-256, and hand that to

```sh
sudo docker exec -i ops-bot-hq-bot-hq-1 node deploy/ops/status-bot.mjs add "<name>"
```

   Then [`bot-status.conf`](../deploy/status-door/bot-status.conf) into `/etc/supervisor/conf.d/`, and `supervisorctl reread && supervisorctl add bot-status`. Never `supervisorctl update` or `reload`: they may restart other programs, such as Hermes.

## Undo

Each works alone and at once. Only the first cuts off every Bot of the door; the second only the named one:

```sh
# the internet has no way in any more
sudo docker exec bot-hq-ts-1 tailscale funnel --https=8443 off
# the key is worth nothing any more
sudo docker exec ops-bot-hq-bot-hq-1 node deploy/ops/status-bot.mjs remove "<name>"
# on the other computer, as root: nothing is left there, and its Hermes is not touched
supervisorctl stop bot-status; supervisorctl remove bot-status; rm -rf /opt/bot-status /etc/supervisor/conf.d/bot-status.conf /var/log/bot-status.log*
```

Last, take the `nodeAttrs` line out of the tailnet policy.

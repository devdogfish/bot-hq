#!/usr/bin/env bash
# The smoke test of a release by Ops (ops.toml). Argument: the server image. No network and no real setting: the server
# must start on an empty database, name its commit, serve the page, and the commands Ops runs in it must work.
set -euo pipefail
server=${1:?server image}
: "${OPS_REVISION:?}"
name=bot-hq-smoke-$$
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT

docker run -d --name "$name" --network none --tmpfs /data:uid=1100,gid=1100 \
  -e SESSION_SECRET=smoke-only -e HQ_DATA_DIR=/data -e PORT=18787 -e BOTHQ_NO_SCHEDULER=1 "$server" >/dev/null

probe='const r = await fetch("http://127.0.0.1:18787/api/health"); const h = await r.json();
  if (!h.ok || h.revision !== process.env.OPS_REVISION) throw new Error("health: " + JSON.stringify(h));
  const page = await fetch("http://127.0.0.1:18787/");
  if (!page.ok || !(await page.text()).includes("<div")) throw new Error("page: " + page.status);'
for attempt in $(seq 30); do
  if docker exec "$name" node --input-type=module -e "$probe" 2>/tmp/bot-hq-smoke.$$; then break; fi
  if ((attempt == 30)); then
    cat /tmp/bot-hq-smoke.$$ >&2
    docker logs "$name" >&2
    exit 1
  fi
  sleep 1
done
rm -f /tmp/bot-hq-smoke.$$
docker exec "$name" node deploy/ops/quiet.mjs
docker exec "$name" node deploy/ops/restore-point.mjs
echo "Smoke test passed"

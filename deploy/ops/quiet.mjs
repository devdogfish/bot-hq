// `switch.before` (ops.toml): exit 0 when no call and no Bot turn is running, so a restart ends nothing.
import { database } from './database.mjs';

const db = database({ readonly: true });
const calls = db?.prepare(`SELECT COUNT(*) AS n FROM rows WHERE kind = 'event'
  AND json_extract(body, '$.call.mode') = 'meeting' AND json_extract(body, '$.call.phase') = 'started'`).get().n ?? 0;
db?.close();
// A server that does not answer has no turn left to cut off.
const health = await fetch(`http://127.0.0.1:${process.env.PORT ?? 8787}/api/health`, { signal: AbortSignal.timeout(5000) })
  .then((r) => r.json()).catch(() => null);
if (calls) console.log(`${calls} call(s) running`);
if (health?.busy) console.log('a Bot is working');
process.exit(calls || health?.busy ? 1 : 0);

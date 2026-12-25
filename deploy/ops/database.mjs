// The database the server uses (server/src/env.ts), for the commands Ops runs. Null when there is none yet.
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export const dataDir = process.env.HQ_DATA_DIR ?? '/var/lib/bot-hq/data';

export function database(options) {
  const file = process.env.DB_PATH
    ?? ['grokbot.db', 'bothq.db'].map((name) => path.join(dataDir, name)).find((candidate) => fs.existsSync(candidate));
  return file && fs.existsSync(file) ? new Database(file, options) : null;
}

// `migrate.restore_point` (ops.toml): a checked copy of the database, taken while the live version runs. The newest
// five are kept, beside the database. To go back: stop Bot HQ, put a copy in the database's place, delete its -wal and
// -shm files, start it. The copy is on the same disk: it is no backup.
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { dataDir, database } from './database.mjs';

const KEEP = 5;
const db = database({ fileMustExist: true });
if (!db) {
  console.log('No database yet, so there is nothing to keep.');
  process.exit(0);
}
const folder = path.join(dataDir, 'restore-points');
fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
const file = path.join(folder, `${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
await db.backup(file);
db.close();
fs.chmodSync(file, 0o600);
const copy = new Database(file);
const check = copy.pragma('quick_check', { simple: true });
copy.close();
if (check !== 'ok') throw new Error(`The copy is damaged: ${check}`);
for (const old of fs.readdirSync(folder).filter((name) => name.endsWith('.db')).sort().slice(0, -KEEP)) {
  fs.rmSync(path.join(folder, old));
}
console.log(`Restore point: ${file}`);

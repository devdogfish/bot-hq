// The Bots of the status door (docs/status-door.md), in the running container:
//   status-bot.mjs list                       their names
//   status-bot.mjs add "<name>" < key.sha256  adds one, or gives it a new key; the hash of the key in hex, never the key
//   status-bot.mjs remove "<name>"            its key is worth nothing from the next request on
import crypto from 'node:crypto';
import fs from 'node:fs';
import { database } from './database.mjs';

const [action, name] = process.argv.slice(2);
const db = database({ fileMustExist: true });
if (!db) throw new Error('no database');
const owner = db.prepare('SELECT id FROM users WHERE lower(email)=?').get((process.env.HQ_TAILSCALE_OWNER_EMAIL ?? '').trim().toLowerCase());
if (!owner) throw new Error('no owner');
if (action === 'add' && name) {
  const hash = fs.readFileSync(0, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('expected the SHA-256 of the key in hex on standard input');
  db.transaction(() => {
    const { changes } = db.prepare('UPDATE status_bots SET key_hash=? WHERE user_id=? AND name=?').run(hash, owner.id, name);
    if (!changes) db.prepare('INSERT INTO status_bots(id,user_id,name,key_hash,created_at) VALUES (?,?,?,?,?)').run(`status_${crypto.randomBytes(9).toString('base64url')}`, owner.id, name, hash, Date.now());
    console.log(changes ? 'new key' : 'added');
  })();
} else if (action === 'remove' && name) {
  console.log(db.prepare('DELETE FROM status_bots WHERE user_id=? AND name=?').run(owner.id, name).changes ? 'removed' : 'there is none of that name');
} else if (action === 'list') {
  for (const bot of db.prepare('SELECT name FROM status_bots WHERE user_id=? ORDER BY created_at').all(owner.id)) console.log(bot.name);
} else {
  console.error('list | add <name> | remove <name>');
  process.exitCode = 2;
}

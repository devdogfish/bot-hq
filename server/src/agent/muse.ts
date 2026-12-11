import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { hub } from '../lib/hub.js';
import { MUSE_KIND, museConfig } from './muse-client.js';

export { askMuse, MUSE_KIND, museReplyPreamble } from './muse-client.js';

/** Makes the Muse Bot for the team's owner once Muse is configured. Never renames or moves one. */
export function ensureMuseBot(config = museConfig()): string | null {
  if (!config) return null;
  const existing = db.prepare("SELECT id FROM bots WHERE kind=? AND archived_at IS NULL LIMIT 1").get(MUSE_KIND) as { id: string } | undefined;
  if (existing) return existing.id;
  // The team's owner: the primary Bot's (Trevor's) account, else the oldest live Bot's.
  const owner = db.prepare("SELECT user_id FROM bots WHERE archived_at IS NULL AND COALESCE(kind,'agent')='agent' ORDER BY is_primary DESC, created_at ASC LIMIT 1")
    .get() as { user_id: string } | undefined;
  if (!owner) return null;
  const id = newId('bot');
  db.prepare(
    `INSERT INTO bots(id,user_id,name,label,description,avatar_shape,avatar_color,kind,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, owner.user_id, 'Muse', "Meta's agent",
    'Searches Facebook and Instagram and acts there (Marketplace, events, pages), through its own chat in Quantself Messages.',
    'sparkle', 'blue', MUSE_KIND, now(), now());
  hub.emit(owner.user_id, { type: 'roster' });
  return id;
}


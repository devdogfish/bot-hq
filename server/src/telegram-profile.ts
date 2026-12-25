/** A Bot's name and photo are the same in Bot HQ and on its Telegram bot (Quantself's chats and calls follow Telegram).
 * Each side is compared with what was last synced: the one that changed wins; when both changed, Bot HQ does. The first
 * sync takes Telegram's. The Bot's own token speaks to the Bot API, so no account of the Owner is involved. */
import crypto from 'node:crypto';
import { db, now } from './db.js';

export interface TelegramProfile {
  name(): Promise<string>;
  setName(name: string): Promise<void>;
  /** The current photo's stable id, or null. */
  photo(): Promise<{ id: string; fileId: string } | null>;
  download(fileId: string): Promise<Buffer>;
  setPhoto(jpeg: Buffer): Promise<void>;
  removePhoto(): Promise<void>;
}

export class TelegramError extends Error {
  constructor(message: string, readonly retryAfter?: number) { super(message); }
}

export function telegramProfile(token: string, base = process.env.TELEGRAM_API_URL ?? 'https://api.telegram.org'): TelegramProfile {
  const botId = Number(token.split(':')[0]);
  async function call<T>(method: string, body?: Record<string, unknown> | FormData): Promise<T> {
    // The URL holds the token: no error from here may carry it.
    const res = await fetch(`${base}/bot${token}/${method}`, {
      method: 'POST', signal: AbortSignal.timeout(20_000),
      ...(body instanceof FormData ? { body } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }),
    }).catch((e) => { throw new TelegramError(`${method}: ${e?.name ?? 'request failed'}`); });
    const data = (await res.json().catch(() => null)) as { ok?: boolean; result?: T; description?: string; parameters?: { retry_after?: number } } | null;
    if (!data?.ok) throw new TelegramError(`${method}: ${data?.description ?? res.status}`, data?.parameters?.retry_after);
    return data.result as T;
  }
  return {
    name: async () => (await call<{ name: string }>('getMyName')).name,
    setName: async (name) => { await call('setMyName', { name }); },
    photo: async () => {
      const { photos } = await call<{ photos: { file_id: string; file_unique_id: string }[][] }>('getUserProfilePhotos', { user_id: botId, limit: 1 });
      const largest = photos[0]?.at(-1);
      return largest ? { id: largest.file_unique_id, fileId: largest.file_id } : null;
    },
    download: async (fileId) => {
      const { file_path } = await call<{ file_path: string }>('getFile', { file_id: fileId });
      const res = await fetch(`${base}/file/bot${token}/${file_path}`, { signal: AbortSignal.timeout(20_000) })
        .catch((e) => { throw new TelegramError(`download: ${e?.name ?? 'request failed'}`); });
      if (!res.ok) throw new TelegramError(`download: ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    },
    setPhoto: async (jpeg) => {
      const form = new FormData();
      form.set('photo', JSON.stringify({ type: 'static', photo: 'attach://file' }));
      form.set('file', new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' }), 'photo.jpg');
      await call('setMyProfilePhoto', form);
    },
    removePhoto: async () => { await call('removeMyProfilePhoto'); },
  };
}

export const photoHash = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);

/** Stores (or clears) a Bot's photo; the hash names its version in URLs. */
export function savePhoto(botId: string, jpeg: Buffer | null) {
  db.prepare('UPDATE bots SET photo=?, photo_hash=?, updated_at=? WHERE id=?').run(jpeg, jpeg ? photoHash(jpeg) : null, now(), botId);
}

type Row = { id: string; name: string; photo: Buffer | null; photo_hash: string | null; telegram_token: string;
  synced_name: string | null; synced_telegram_photo: string | null; synced_photo_hash: string | null };

const read = (id: string) => db.prepare(
  "SELECT id, name, photo, photo_hash, telegram_token, synced_name, synced_telegram_photo, synced_photo_hash FROM bots WHERE id=? AND archived_at IS NULL AND telegram_token IS NOT NULL",
).get(id) as Row | undefined;

const running = new Map<string, Promise<boolean>>();
const retryAt = new Map<string, number>();

/** Brings one Bot's two profiles together; answers whether Bot HQ's own changed. */
export function syncProfile(botId: string, open: (token: string) => TelegramProfile = telegramProfile): Promise<boolean> {
  const next = (running.get(botId) ?? Promise.resolve(false)).catch(() => false).then(() => reconcile(botId, open));
  running.set(botId, next);
  return next;
}

async function reconcile(botId: string, open: (token: string) => TelegramProfile): Promise<boolean> {
  const bot = read(botId);
  if (!bot || Date.now() < (retryAt.get(botId) ?? 0)) return false;
  const telegram = open(bot.telegram_token);
  let changed = false;
  try {
    // The first sync has nothing to compare with: Telegram's wins, except where it has no photo yet.
    const first = bot.synced_name === null;
    const name = await telegram.name();
    if (!first && bot.name !== bot.synced_name) {
      if (bot.name !== name) await telegram.setName(bot.name);
      db.prepare('UPDATE bots SET synced_name=? WHERE id=?').run(bot.name, botId);
    } else {
      // Only if the Owner has not renamed it here while Telegram was being asked.
      if (name && name !== bot.name) changed = db.prepare('UPDATE bots SET name=?, updated_at=? WHERE id=? AND name=?').run(name, now(), botId, bot.name).changes > 0;
      db.prepare('UPDATE bots SET synced_name=? WHERE id=?').run(name || bot.name, botId);
    }

    const remote = await telegram.photo();
    const localChanged = first ? !remote && !!bot.photo : bot.photo_hash !== bot.synced_photo_hash;
    if (localChanged) {
      if (bot.photo) await telegram.setPhoto(bot.photo);
      else if (remote) await telegram.removePhoto();
      const after = bot.photo ? await telegram.photo() : null;
      db.prepare('UPDATE bots SET synced_telegram_photo=?, synced_photo_hash=? WHERE id=?').run(after?.id ?? null, bot.photo_hash, botId);
    } else if (first || (remote?.id ?? null) !== bot.synced_telegram_photo) {
      const bytes = remote ? await telegram.download(remote.fileId) : null;
      const hash = bytes ? photoHash(bytes) : null;
      if (read(botId)?.photo_hash === bot.photo_hash) {
        if (hash !== bot.photo_hash) { savePhoto(botId, bytes); changed = true; }
        db.prepare('UPDATE bots SET synced_telegram_photo=?, synced_photo_hash=? WHERE id=?').run(remote?.id ?? null, hash, botId);
      }
    }
  } catch (e) {
    if (e instanceof TelegramError && e.retryAfter) retryAt.set(botId, Date.now() + e.retryAfter * 1000);
    console.warn(`[telegram-profile] ${botId}: ${(e as Error).message}`);
  }
  return changed;
}

export const syncedBotIds = () =>
  (db.prepare('SELECT id FROM bots WHERE telegram_token IS NOT NULL AND archived_at IS NULL').all() as { id: string }[]).map((b) => b.id);

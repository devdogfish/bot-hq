import type { Context, MiddlewareHandler } from 'hono';
import crypto from 'node:crypto';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { env } from '../env.js';
import { db, now } from '../db.js';
import { token } from './ids.js';
import type { User } from '../types.js';

const COOKIE = 'bothq_session';
/** Sessions signed in before the project was renamed keep working until they expire or sign out. */
const LEGACY_COOKIE = 'grokbot_session';
const sessionToken = (c: Context) => getCookie(c, COOKIE) ?? getCookie(c, LEGACY_COOKIE);
const TTL_MS = 30 * 24 * 3600 * 1000;
/** A session is renewed at most once a day, so pages that poll do not write on every request. */
const RENEW_AFTER_MS = 24 * 3600 * 1000;

export type AuthVars = { Variables: { user: User } };

export function createSession(c: Context, userId: string): string {
  const t = token();
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(t, userId, now(), now() + TTL_MS);
  setSessionCookie(c, t);
  return t;
}

function setSessionCookie(c: Context, t: string) {
  setCookie(c, COOKIE, t, { httpOnly: true, sameSite: 'Lax', secure: env.appUrl.startsWith('https:'), path: '/', maxAge: TTL_MS / 1000 });
}

/**
 * Sliding sign-in: a visit moves a live session's end to 30 days from now, so only 30 days without
 * opening Bot HQ sign a browser out. Expired or signed-out sessions are never revived. A session from
 * the old cookie name moves to the current one.
 */
export function renewSession(c: Context) {
  const t = sessionToken(c);
  if (!t) return;
  const at = now();
  const r = db
    .prepare('UPDATE auth_sessions SET expires_at=? WHERE token=? AND expires_at>? AND expires_at<?')
    .run(at + TTL_MS, t, at, at + TTL_MS - RENEW_AFTER_MS);
  if (r.changes) setSessionCookie(c, t);
}

export function destroySession(c: Context) {
  const t = sessionToken(c);
  if (t) db.prepare('DELETE FROM auth_sessions WHERE token=?').run(t);
  deleteCookie(c, COOKIE, { path: '/' });
  deleteCookie(c, LEGACY_COOKIE, { path: '/' });
}

export function userFromToken(t: string | undefined): User | null {
  if (!t) return null;
  const r = db
    .prepare('SELECT u.* FROM auth_sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires_at>?')
    .get(t, now()) as any;
  return r ? { id: r.id, email: r.email, name: r.name, avatarUrl: r.avatar_url, soundSet: r.sound_set === 'none' ? 'none' : 'hollow_bubble' } : null;
}

export const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

/**
 * Tailnet sign-in for the Owner's own devices. On Atlas the server listens on loopback only, so every
 * request arrives through Tailscale Serve, which sets Tailscale-User-Login for devices owned by a
 * person, replaces any value the client sent, and sets none for tagged devices such as the Agents.
 * When it names HQ_TAILSCALE_OWNER_LOGIN, that browser gets a normal session for the Owner's account,
 * with no sign-in link. Off unless both settings are present and the server listens on loopback.
 */
export function signInTailnetOwner(c: Context): User | null {
  if (!env.tailscaleOwnerLogin || !env.tailscaleOwnerEmail || !LOOPBACK.has(env.host)) return null;
  if (c.req.header('tailscale-user-login') !== env.tailscaleOwnerLogin) return null;
  const row = db.prepare('SELECT id FROM users WHERE lower(email)=?').get(env.tailscaleOwnerEmail) as { id: string } | undefined;
  return row ? userFromToken(createSession(c, row.id)) : null;
}

export function userFromCookieHeader(cookieHeader: string | undefined): User | null {
  const parts = cookieHeader?.split(/;\s*/) ?? [];
  for (const name of [COOKIE, LEGACY_COOKIE]) {
    const m = parts.find((p) => p.startsWith(`${name}=`));
    if (m) return userFromToken(decodeURIComponent(m.slice(name.length + 1)));
  }
  return null;
}

export const requireUser: MiddlewareHandler<AuthVars> = async (c, next) => {
  const u = userFromToken(sessionToken(c));
  if (!u) return c.json({ error: 'unauthenticated' }, 401);
  renewSession(c);
  c.set('user', u);
  await next();
};

/**
 * Key for signing in from the machine the server runs on (POST /api/auth/owner). It is derived from
 * SESSION_SECRET, so only someone who can read the server's .env can make it:
 *   printf 'owner-login' | openssl dgst -sha256 -hmac "$SESSION_SECRET" -r | cut -d' ' -f1
 */
export function isOwnerKey(given: string): boolean {
  const want = crypto.createHmac('sha256', env.sessionSecret).update('owner-login').digest();
  const got = Buffer.from(given, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

const ownerUrl = new URL(env.appUrl);
const ownerOrigin = ownerUrl.protocol === 'https:' || ownerUrl.protocol === 'http:' &&
  ['localhost', '127.0.0.1', '[::1]'].includes(ownerUrl.hostname) ? ownerUrl.origin : null;

/** Only Bot HQ's own page in a browser: another site or a script without that origin is refused. */
export const sameOrigin: MiddlewareHandler<AuthVars> = async (c, next) => {
  if (!ownerOrigin || c.req.header('origin') !== ownerOrigin) return c.json({ error: 'Origin not allowed.' }, 403);
  await next();
};

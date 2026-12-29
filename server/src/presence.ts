import type { LiveState, Presence } from './types.js';
import { hub } from './lib/hub.js';

/**
 * Whether a Bot works, wherever the Owner talks with it (devdogfish/office#35). The one place that knows: turns of Bot HQ
 * itself come from its live state (store.ts), all others, such as Telegram, a call, Bops or a job of its own, from the Agent's
 * machine, which sees every turn of its Hermes (Quantself, agents/shared/hermes-modules/bot-hq/status.py).
 *
 * A machine says "working" again every few seconds. When it falls silent, because it crashed or lost the network, its word
 * runs out, so nobody works for ever.
 */
export const REPORT_LASTS_MS = 12_000;

export interface Report { state: 'working' | 'waiting' | null; since: number }

const own = new Map<string, LiveState>();
const reports = new Map<string, Report & { runsOut: NodeJS.Timeout }>();
const shown = new Map<string, Presence>();

export const presenceOf = (botId: string): Presence => shown.get(botId) ?? { botId, state: null, since: null };

function refresh(userId: string, botId: string) {
  const [turn, report] = [own.get(botId), reports.get(botId)];
  const state = turn?.awaiting || report?.state === 'waiting' ? 'waiting' : turn?.isRunning || report?.state === 'working' ? 'working' : null;
  const before = presenceOf(botId);
  if (state === before.state) return;
  const since = state === 'waiting' ? turn?.awaiting?.since ?? report!.since
    : state === 'working' ? Math.min(turn?.isRunning ? turn.startedAt ?? Infinity : Infinity, report?.state === 'working' ? report.since : Infinity, Date.now()) : null;
  const next: Presence = { botId, state, since };
  shown.set(botId, next);
  hub.emit(userId, { type: 'presence', presence: next });
}

/** A turn of Bot HQ's own began, changed or ended. */
export function noticeTurn(userId: string, turn: LiveState) {
  own.set(turn.botId, turn);
  refresh(userId, turn.botId);
}

/** What the Agent's machine says. */
export function noticeReport(userId: string, botId: string, { state, since }: Report) {
  clearTimeout(reports.get(botId)?.runsOut);
  reports.delete(botId);
  if (state) {
    const runsOut = setTimeout(() => { reports.delete(botId); refresh(userId, botId); }, REPORT_LASTS_MS);
    runsOut.unref();
    reports.set(botId, { state, since, runsOut });
  }
  refresh(userId, botId);
}

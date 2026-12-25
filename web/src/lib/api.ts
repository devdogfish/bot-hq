import type { ApprovalChoice, Bot, ComputerState, LiveState, Routine, Row, SecureInputKind, SecureInputResult, User } from '@shared/types';

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'include',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
    throw new ApiError(res.status, msg);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}


export interface RoomMember { id: string; name: string; label: string; avatarShape: string; avatarColor: string; photoUrl: string | null }

export interface OwnerSecretMetadata {
  ref: string;
  kind: SecureInputKind;
  site: string;
  label: string;
  one_time: boolean;
  expires_at: string | null;
}

type SecureInputDecision =
  | { decision: 'submit'; fields: Record<string, string>; one_time?: boolean }
  | { decision: 'decline' };

export const api = {
  me: () => req<{ user: User | null; devLogin: boolean }>('GET', '/auth/me'),
  devLogin: (email: string, name?: string) => req<{ ok: true }>('POST', '/auth/dev', { email, name }),
  setSoundSet: (soundSet: string) => req<{ soundSet: string }>('PATCH', '/me/sound', { soundSet }),
  logout: () => req<{ ok: true }>('POST', '/auth/logout'),

  bots: () => req<{ bots: Bot[]; live: LiveState[] }>('GET', '/bots'),
  createBot: (b: Pick<Bot, 'name' | 'avatarShape' | 'avatarColor' | 'mode'>) => req<{ bot: Bot }>('POST', '/bots', b),
  markRead: (id: string) => req<{ ok: true }>('POST', `/bots/${id}/read`),
  rows: (id: string) => req<{ generation: number; rows: Row[] }>('GET', `/bots/${id}/rows`),
  send: (id: string, text: string, mode?: 'draft') => req<{ row: Row }>('POST', `/bots/${id}/messages`, { text, mode }),
  reactToRow: (id: string, seq: number, reaction: string) => req<{ row: Row }>('PATCH', `/bots/${id}/rows/${seq}/reaction`, { reaction }),
  forwardRow: (id: string, seq: number, toBotId: string) => req<{ row: Row }>('POST', `/bots/${id}/rows/${seq}/forward`, { toBotId }),
  interrupt: (id: string) => req<{ ok: true }>('POST', `/bots/${id}/interrupt`),
  setPaused: (id: string, paused: boolean) => req<{ paused: boolean }>('PATCH', `/bots/${id}/pause`, { paused }),
  setArchived: (id: string, archived: boolean) => req<{ bot: Bot }>('PATCH', `/bots/${id}/archive`, { archived }),
  fresh: (id: string) => req<{ ok: true }>('POST', `/bots/${id}/fresh`),

  approve: (approvalId: string, decision: ApprovalChoice) => req<{ ok: true }>('POST', `/approvals/${approvalId}`, { decision }),
  answer: (id: string, seq: number, answer: string) => req<{ ok: true }>('POST', `/bots/${id}/cards/${seq}/answer`, { answer }),
  startMeetingRequest: (id: string, seq: number) => req<{ row: Row }>('POST', `/bots/${id}/cards/${seq}/start`),
  dismiss: (id: string, seq: number) => req<{ ok: true }>('POST', `/bots/${id}/cards/${seq}/dismiss`),

  secureInput: (id: string, input: SecureInputDecision) => req<SecureInputResult>('POST', `/secure-input/${encodeURIComponent(id)}`, input),
  ownerSecrets: (botId: string) => req<OwnerSecretMetadata[]>('GET', `/config/bots/${encodeURIComponent(botId)}/owner-secrets`),
  revokeOwnerSecret: (botId: string, ref: string) => req<void>('DELETE', `/config/bots/${encodeURIComponent(botId)}/owner-secrets/${encodeURIComponent(ref)}`),

  routines: (id: string) => req<{ routines: Routine[] }>('GET', `/bots/${id}/routines`),
  setRoutine: (rid: string, enabled: boolean) => req<{ routine: Routine }>('PATCH', `/routines/${rid}`, { enabled }),

  computer: () => req<{ computer: ComputerState }>('GET', '/computer'),


  roomMembers: (id: string) => req<{ members: RoomMember[] }>('GET', `/rooms/${id}/members`),
  setRoomMembers: (id: string, botIds: string[]) => req<{ ok: true; members: string[] }>('PUT', `/rooms/${id}/members`, { botIds }),
  createRoom: (name: string, botIds: string[]) => req<{ id: string }>('POST', '/rooms', { name, botIds }),
};

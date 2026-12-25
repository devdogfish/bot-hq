import type { Bot, EngineInfo, LibraryFile, Memory, Routine, Skill, Task } from '@shared/types';
import { ApiError } from './api';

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
  return res.json() as Promise<T>;
}

export interface BotSettingsBundle {
  memories: Memory[];
  skills: Skill[];
  routines: Routine[];
  tasks: Task[];
  memory: { lastConsolidatedAt: number | null; historyChars: number; compactAtChars: number; lastCompaction: { method: string; created_at: number } | null };
}

export interface LibraryListing { status: 'ok' | 'asleep' | 'error'; path: string; files: LibraryFile[]; error?: string }

export interface AgentSettings {
  hermesUrl: string;
  hermesKeySet: boolean;
  websockifyUrl: string;
  vncPasswordSet: boolean;
  cdpPort: number | null;
  ownerSecretPort: number;
  ownerSecretTokenSet: boolean;
}

/** Production model (`provider`/`model`) and the direct-chat override (`chatProvider`/`chatModel`); null clears. */
export type EnginePatch = Partial<Record<'provider' | 'model' | 'chatProvider' | 'chatModel', string | null>>;

export type BotPatch = Partial<Pick<Bot, 'name' | 'label' | 'description' | 'instructions' | 'avatarShape' | 'avatarColor' | 'effort' | 'mode' | 'parentBotId'>>;

export const configApi = {
  settings: (botId: string) => req<BotSettingsBundle>('GET', `/bots/${botId}/settings`),
  updateBot: (botId: string, p: BotPatch) => req<{ bot: Bot }>('PATCH', `/bots/${botId}`, p),
  /** A JPEG; Telegram gets the same one. */
  setPhoto: async (botId: string, jpeg: Blob) => {
    const res = await fetch(`/api/bots/${botId}/photo`, { method: 'PUT', credentials: 'include', headers: { 'Content-Type': 'image/jpeg' }, body: jpeg });
    const data = (await res.json().catch(() => null)) as { bot?: Bot; error?: string } | null;
    if (!res.ok || !data?.bot) throw new ApiError(res.status, data?.error ?? res.statusText);
    return { bot: data.bot };
  },
  removePhoto: (botId: string) => req<{ bot: Bot }>('DELETE', `/bots/${botId}/photo`),
  deleteBot: (botId: string) => req<{ ok: true }>('DELETE', `/bots/${botId}`),
  makePrimary: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/primary`),
  fresh: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/fresh`),

  deleteMemory: (id: string) => req<{ ok: true }>('DELETE', `/memories/${id}`),

  createSkill: (botId: string, s: Pick<Skill, 'name' | 'description' | 'body'>) => req<{ skill: Skill }>('POST', `/bots/${botId}/skills`, s),
  updateSkill: (id: string, s: Partial<Pick<Skill, 'name' | 'description' | 'body'>>) => req<{ skill: Skill }>('PATCH', `/skills/${id}`, s),
  deleteSkill: (id: string) => req<{ ok: true }>('DELETE', `/skills/${id}`),

  setRoutine: (id: string, enabled: boolean) => req<{ routine: Routine }>('PATCH', `/routines/${id}`, { enabled }),
  runRoutine: (id: string) => req<{ ok: true }>('POST', `/routines/${id}/run`),
  deleteRoutine: (id: string) => req<{ ok: true }>('DELETE', `/routines/${id}`),

  tasks: () => req<{ tasks: Task[] }>('GET', '/tasks'),
  botTasks: (botId: string) => req<{ tasks: Task[] }>('GET', `/bots/${botId}/tasks`),

  files: (botId: string, path = '', wake = false) => req<LibraryListing>('GET', `/bots/${botId}/files?path=${encodeURIComponent(path)}${wake ? '&wake=1' : ''}`),
  downloadFile: (botId: string, path: string) => req<{ url: string }>('POST', `/bots/${botId}/files/download`, { path }),

  /** Tells the bot the person has stopped driving its screen. */
  handback: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/handback`),

  agent: (botId: string) => req<{ agent: AgentSettings }>('GET', `/bots/${botId}/agent`),
  setAgent: (botId: string, input: AgentSettings & { hermesKey: string; vncPassword: string; ownerSecretToken: string }) =>
    req<{ agent: AgentSettings }>('PUT', `/bots/${botId}/agent`, input),

  checkChrome: (botId: string) => req<{ browser: string }>('GET', `/bots/${botId}/agent/chrome`),

  engine: (botId: string) => req<{ engine: EngineInfo }>('GET', `/bots/${botId}/engine`),
  setEngine: (botId: string, p: EnginePatch) => req<{ engine: EngineInfo }>('PATCH', `/bots/${botId}/engine`, p),
  restartEngine: (botId: string) => req<{ engine: EngineInfo }>('POST', `/bots/${botId}/engine/restart`),
  /** Stops the private screen the agent runs for itself, so its computer work shows on the screen in the app. */
  stopOwnScreen: (botId: string) => req<{ engine: EngineInfo }>('POST', `/bots/${botId}/engine/screen/stop`),


  logout: () => req<{ ok: true }>('POST', '/auth/logout'),
};

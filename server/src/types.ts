// Shared API contract between server and web (web imports these as types only).

export type AvatarShape =
  | 'blob' | 'pebble' | 'bean' | 'egg' | 'squircle' | 'tablet' | 'capsule' | 'cylinder' | 'hex'
  | 'gem' | 'crystal' | 'wedge' | 'shield' | 'dome' | 'arch' | 'cloud' | 'teardrop' | 'leaf'
  | 'square' | 'sparkle' | 'clover' | 'flower' | 'heart' | 'house' | 'star';

export type AvatarColor =
  | 'black' | 'brown' | 'red' | 'orange' | 'yellow' | 'green' | 'cyan' | 'blue' | 'violet' | 'magenta' | 'gray';

export const SOUND_SETS = ['hollow_bubble', 'none'] as const;
export type SoundSet = typeof SOUND_SETS[number];
export interface User { id: string; email: string; name: string; avatarUrl: string | null; soundSet: SoundSet }

export interface Bot {
  id: string;
  name: string;
  label: string;
  description: string;
  instructions: string;
  avatarShape: AvatarShape;
  avatarColor: AvatarColor;
  /** The Bot's picture, shown instead of the drawn avatar; the same one its Telegram bot has. */
  photoUrl: string | null;
  mode: 'personal' | 'teammate';
  isPrimary: boolean;
  parentBotId: string | null;
  archivedAt: number | null;
  paused: boolean;
  draftOnlyAvailable?: boolean;
  /** 'room' = group chat (members answer instead of the bot itself). 'muse' = Meta's Muse agent through its chat in
   *  Quantself Messages (Quantself ADR 0115): no engine, screen, tasks or memory. */
  kind?: 'agent' | 'room' | 'muse';
  pinned: boolean;
  effort: 'low' | 'medium' | 'high' | 'xhigh';
  /** Voice chat settings: whose voice, its ID and model there, speed multiplier, BCP-47 language or 'auto'. */
  voiceProvider: VoiceProviderId;
  voiceModel: string;
  voice: string;
  voiceSpeed: number;
  voiceLanguage: string;
  /** Hermes engine: production model id and provider for this bot; null = the engine's default. */
  model: string | null;
  provider: string | null;
  /** Model the Owner picked for direct chat; null = chat uses the production model. */
  chatModel: string | null;
  chatProvider: string | null;
  generation: number;
  unread: number;
  lastPreview: string | null;
  lastActivityAt: number;
  createdAt: number;
}

/** A transcript row. `seq` orders rows; `updatedSeq` is a per-bot revision counter (rows are rewritten while streaming). */
export interface Row {
  botId: string;
  generation: number;
  seq: number;
  updatedSeq: number;
  kind: RowKind;
  body: RowBody;
  createdAt: number;
}

export type RowKind = 'message' | 'tool-call' | 'card' | 'event' | 'notice';

export type RowBody =
  | MessageBody
  | ToolCallBody
  | CardBody
  | EventBody
  | NoticeBody;

export interface MessageBody {
  type: 'message';
  role: 'user' | 'assistant';
  text: string;
  streaming?: boolean;
  draftOnly?: boolean;
  /** What the office's page called this message when it sent it, so that sending again changes nothing (routes-office.ts). */
  sentId?: string;
  /** Set when a message came from another bot, a routine or a voice call rather than the user typing. */
  from?: { kind: 'bot' | 'routine' | 'voice'; id: string; name: string };
  citations?: { url: string; title?: string }[];
  /** The Agent's tapback on one of the Owner's messages (one per message, like iMessage). */
  /** One of the six tapbacks, or any single emoji (kind 'emoji'). */
  reaction?: { kind: ReactionKind | 'emoji'; emoji?: string; at: number };
}

export const REACTION_KINDS = ['heart', 'thumbs_up', 'thumbs_down', 'haha', 'emphasis', 'question'] as const;
export type ReactionKind = typeof REACTION_KINDS[number];
/** The emoji each tapback shows as. */
export const REACTION_EMOJI: Record<ReactionKind, string> = {
  heart: '❤️', thumbs_up: '👍', thumbs_down: '👎', haha: '😂', emphasis: '‼️', question: '❓',
};

/** A tapback name, 'none', or exactly one emoji (one grapheme with an emoji in it). */
export function parseReaction(raw: unknown): { kind: ReactionKind } | { kind: 'emoji'; emoji: string } | 'none' | null {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value === 'none') return 'none';
  if ((REACTION_KINDS as readonly string[]).includes(value)) return { kind: value as ReactionKind };
  if (!value || value.length > 16) return null;
  const graphemes = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value)];
  return graphemes.length === 1 && /\p{Extended_Pictographic}/u.test(value) ? { kind: 'emoji', emoji: value } : null;
}

export interface ToolCallBody {
  type: 'tool-call';
  callId: string;
  name: string;
  /** Human phrase, e.g. "Clicking on screen". */
  label: string;
  status: 'running' | 'done' | 'error' | 'awaiting-approval' | 'denied';
  args?: unknown;
  summary?: string;
  /** Data URL thumbnail for computer actions. */
  screenshot?: string;
}

export type ApprovalChoice = 'once' | 'session' | 'always' | 'deny';

export type SecureInputKind = 'login' | 'phone' | 'code' | 'text';
export type SecureInputResult = { status: 'ready'; ref: string } | { status: 'declined' };

export interface SecureInputCard {
  type: 'card';
  card: 'secure-input';
  requestId: string;
  kind: SecureInputKind;
  site: string;
  label: string;
  reason: string;
  oneTime: boolean;
  status: 'pending' | SecureInputResult['status'];
}

export type CardBody =
  | SecureInputCard
  | {
      type: 'card';
      card: 'approval';
      approvalId: string;
      title: string;
      detail: string;
      tool: string;
      toolkit?: string;
      toolkitName?: string;
      logo?: string;
      args: unknown;
      choices?: ApprovalChoice[];
      status: 'pending' | 'allowed' | 'session' | 'always' | 'denied' | 'expired' | 'unconfirmed';
    }
  | {
      type: 'card';
      card: 'question';
      question: string;
      options: string[];
      status: 'pending' | 'answered' | 'dismissed';
      answer?: string;
    }
  | {
      /** Work asked for in a meeting. No Agent is told of it before the Owner says yes here. */
      type: 'card';
      card: 'meeting-request';
      request: string;
      callId: string;
      status: 'pending' | 'started' | 'dismissed';
    }
  | {
      type: 'card';
      card: 'connect';
      toolkit: string;
      toolkitName: string;
      logo?: string;
      reason: string;
      status: 'pending' | 'connected' | 'skipped';
    }
  | {
      type: 'card';
      card: 'draft';
      channel: 'email' | 'slack' | 'message';
      to: string;
      subject?: string;
      text: string;
      approvalId: string;
      status: 'pending' | 'sent' | 'discarded';
    };

export interface EventBody {
  type: 'event';
  event: 'routine-created' | 'routine-updated' | 'routine-run' | 'task-changed' | 'bot-message' | 'conversation-cleared' | 'computer' | 'voice-call' | 'gateway-health';
  text: string;
  ref?: string;
  /** voice-call only: the call record (set on the end-of-call row). */
  call?: VoiceCallRecord;
}

export interface VoiceCallRecord {
  id: string;
  mode?: 'meeting';
  /** Only the Owner and the Agent were on it, and the call service said so. Without it, others may have been there. */
  kind?: 'call';
  phase: 'started' | 'ended';
  durationMs?: number;
  summary?: string;
  transcript?: { role: 'user' | 'assistant'; text: string; speaker?: string; at?: number }[];
  tasks?: string[];
}

/** What a browser needs to join a call with an Agent on LiveKit. */
export interface CallAccess {
  id: string;
  url: string;
  token: string;
  /** The Agent's identity in the room. */
  agent: string;
}

export interface VoiceOption { id: string; name: string; gender?: string }

export type VoiceProviderId = 'xai' | 'gpt-live';

export interface VoiceProviderOptions {
  id: VoiceProviderId;
  name: string;
  /** False without a key on the server. */
  available: boolean;
  models: string[];
  voices: VoiceOption[];
  previews: boolean;
}

export interface VoiceOptions {
  providers: VoiceProviderOptions[];
  languages: { code: string; name: string }[];
  speeds: number[];
}

export interface NoticeBody { type: 'notice'; text: string; tone?: 'info' | 'warn' | 'error'; routineId?: string }

export type ActivityKind =
  | 'thinking' | 'working' | 'searching_web' | 'reading_web' | 'browsing_web' | 'on_its_computer'
  | 'running_commands' | 'waiting_on_command' | 'messaging_named' | 'connecting_service'
  | 'waiting_for_you' | 'drafting_file' | 'remembering';

export interface LiveState {
  botId: string;
  isRunning: boolean;
  activity: { kind: ActivityKind; detail?: string; since: number } | null;
  awaiting: { reason: string; since: number } | null;
  startedAt: number | null;
  /** Short line from the model's live reasoning, shown next to "Thinking". */
  caption?: string | null;
  /** Tool calls made so far in the current turn. */
  steps?: number;
}

/** Whether a Bot works, wherever the Owner talks with it (presence.ts); `waiting`: for the Owner's yes. */
export interface Presence { botId: string; state: 'working' | 'waiting' | null; since: number | null }

export interface Routine {
  id: string; botId: string; name: string; prompt: string; schedule: string; timezone: string;
  enabled: boolean; nextRunAt: number | null; lastRunAt: number | null; description: string;
}

export interface Task { id: string; botId: string; title: string; state: 'working' | 'needs_input' | 'done'; note: string; updatedAt: number }

export interface Memory { id: string; botId: string; text: string; createdAt: number; source?: 'chat' | 'learned' }

export interface Skill { id: string; botId: string; name: string; description: string; body: string; createdAt: number; updatedAt: number }

export interface LibraryFile { name: string; size: number; modifiedAt: number; isDir: boolean }

export interface ComputerState {
  status: 'absent' | 'creating' | 'starting' | 'running' | 'suspending' | 'suspended' | 'resuming' | 'error' | 'stopped';
  error: string | null;
  /** Screen registered for each Agent. */
  screens: { botId: string; screenId: string; revision?: number; width?: number; height?: number }[];
}

/** A model provider Hermes can use (subscription sign-in or API key). */
export interface EngineProvider {
  id: string;
  name: string;
  kind: 'subscription' | 'api_key';
  connected: boolean;
  /** Suggested model ids for this provider. */
  models: string[];
}

/** The Hermes agent that runs one bot. */
export interface EngineInfo {
  botId: string;
  kind: 'remote' | 'primary' | 'managed' | null;
  /** Hermes profile name ('default' for the primary bot). */
  profile: string;
  status: 'ready' | 'starting' | 'stopped' | 'error';
  error: string | null;
  model: string | null;
  provider: string | null;
  /** Direct-chat override; null = chat uses the production model above. */
  chatModel: string | null;
  chatProvider: string | null;
  version: string | null;
  providers: EngineProvider[];
  /** Hermes is running a private screen of its own for this agent, so its computer work is not on the screen the app shows. */
  ownScreen: boolean;
}

/** Server-sent events on GET /api/events */
export type ServerEvent =
  | { type: 'hello'; serverTime: number }
  | { type: 'rows'; botId: string; generation: number; rows: Row[] }
  | { type: 'cleared'; botId: string; generation: number }
  | { type: 'live'; state: LiveState }
  | { type: 'presence'; presence: Presence }
  | { type: 'roster' }
  | { type: 'bot'; bot: Bot }
  | { type: 'computer'; state: ComputerState }
  | { type: 'routines'; botId: string }
  | { type: 'tasks'; botId: string }
  | { type: 'memories'; botId: string }
  | { type: 'ping' };

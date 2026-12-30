import type { VoiceOption, VoiceProviderId } from '../types.js';
import { gptLiveProvider } from './gpt-live.js';
import { xaiProvider } from './xai.js';

/** A short-lived credential that opens one realtime connection. The long-lived key never leaves this server. */
export interface VoiceSecret { clientSecret: string; expiresAt: number }

/**
 * Whose voice a Bot speaks with. The Agent's call service (Quantself, hermes-modules/calls/voice.py) has the other half: it
 * reads `provider` in the session and talks that protocol. Everything else about a call is the same for all of them.
 */
export interface VoiceProvider {
  id: VoiceProviderId;
  name: string;
  readonly available: boolean;
  unavailableMessage: string;
  defaultVoice: string;
  /** The first is the default. */
  models: string[];
  /** Whether it stays silent by itself until it is asked, as a booked meeting with guests needs. Without that the Agent's call service has to keep it silent. */
  meetings: boolean;
  listVoices(): Promise<VoiceOption[]>;
  /** What a voice designed for the Owner is described as; undefined for a ready-made one. */
  designed?(voice: string): string | undefined;
  secret(): Promise<VoiceSecret | null>;
  websocketUrl(model: string): string;
  /** A sample as mp3; without it the settings offer none. */
  preview?(p: { voice: string; language: string; text: string; speed: number }): Promise<ArrayBuffer | null>;
}

/** The first is the default. */
export const PROVIDERS: VoiceProvider[] = [xaiProvider, gptLiveProvider];
export const providerOf = (id: unknown) => PROVIDERS.find((p) => p.id === id);

interface VoiceColumns { voice?: string; voice_provider?: string; voice_model?: string | null; voice_saved?: string }
type Saved = Partial<Record<string, { voice: string; model: string | null }>>;
const savedOf = (bot: VoiceColumns): Saved => JSON.parse(bot.voice_saved || '{}');

/** The voice a Bot speaks with: its own choice, or with `meeting` the one it has at a provider that can do meetings by itself. */
export function voiceOf(bot: VoiceColumns, meeting = false): { provider: VoiceProvider; voice: string; model: string } {
  const chosen = providerOf(bot.voice_provider) ?? PROVIDERS[0];
  const provider = meeting && !chosen.meetings ? PROVIDERS.find((p) => p.meetings)! : chosen;
  const { voice, model } = provider === chosen ? { voice: bot.voice, model: bot.voice_model } : savedOf(bot)[provider.id] ?? {};
  return { provider, voice: voice || provider.defaultVoice, model: model && provider.models.includes(model) ? model : provider.models[0] };
}

/** The columns that change when a Bot moves to another provider. Its voice and model there come back when it returns. */
export function switchProvider(bot: VoiceColumns, to: VoiceProvider) {
  const from = voiceOf(bot);
  const saved = { ...savedOf(bot), [from.provider.id]: { voice: from.voice, model: bot.voice_model ?? null } };
  const next = saved[to.id];
  return { voice_provider: to.id, voice: next?.voice ?? to.defaultVoice, voice_model: next?.model ?? null, voice_saved: JSON.stringify(saved) };
}

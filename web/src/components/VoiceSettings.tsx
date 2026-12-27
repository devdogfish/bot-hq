import { useEffect, useState } from 'react';
import type { Bot } from '@shared/types';
import { useStore } from '../store';
import { voiceApi, type VoiceOptions } from '../voice/api';
import { endCall, isCallActive, startCall, useCall } from '../calls/call';
import { Icon } from './Icon';
import { MiniSelect } from './MiniSelect';

type SettingsOptions = VoiceOptions;
type VoiceFields = Pick<Bot, 'voiceProvider' | 'voiceModel' | 'voice' | 'voiceSpeed' | 'voiceLanguage'>;

const FALLBACK: SettingsOptions = {
  providers: [],
  languages: [{ code: 'auto', name: 'Auto-detect' }, { code: 'en', name: 'English' }],
  speeds: [0.7, 0.85, 1, 1.15, 1.3, 1.5],
};

const speedLabel = (s: number) => `${Number(s.toFixed(2))}x`;

/** "Voice chat" section of the details panel: voice, speed, language (saved per bot), preview, start a call. */
export function VoiceSettings({ bot }: { bot: Bot }) {
  const [opts, setOpts] = useState<SettingsOptions>(FALLBACK);
  const [changingVoice, setChangingVoice] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inCall = useCall((s) => isCallActive(s) && s.botId === bot.id);

  useEffect(() => { voiceApi.options().then(setOpts).catch(() => {}); }, []);
  useEffect(() => setError(null), [bot.id]);

  const updateBot = (patch: Partial<VoiceFields>) => {
    useStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === bot.id ? { ...b, ...patch } : b)) }));
  };

  const save = async (patch: Partial<VoiceFields>) => {
    const changesVoice = patch.voice !== undefined || patch.voiceProvider !== undefined || patch.voiceModel !== undefined;
    if (changesVoice && changingVoice) return;
    if (changesVoice) setChangingVoice(true);
    const prev = useStore.getState().bots.find((b) => b.id === bot.id);
    updateBot(patch);
    setError(null);
    try {
      const res = await fetch(`/api/bots/${bot.id}`, { method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // Another provider brings the voice and model the Bot last had there.
      if (patch.voiceProvider) {
        const { bot: saved } = await res.json() as { bot: Bot };
        updateBot({ voiceProvider: saved.voiceProvider, voice: saved.voice, voiceModel: saved.voiceModel });
      }
    } catch {
      if (prev) updateBot(Object.fromEntries(Object.keys(patch).map((k) => [k, prev[k as keyof VoiceFields]])));
      setError('Couldn’t save that setting.');
    } finally {
      if (changesVoice) setChangingVoice(false);
    }
  };

  const preview = async () => {
    if (previewing || changingVoice) return;
    setPreviewing(true); setError(null);
    try { await voiceApi.preview({ botId: bot.id, voice: bot.voice, speed: bot.voiceSpeed, language: bot.voiceLanguage }); }
    catch (e) { setError((e as Error).message || 'Preview unavailable'); }
    finally { setPreviewing(false); }
  };

  const provider = opts.providers.find((p) => p.id === bot.voiceProvider);
  const catalog = provider?.voices ?? [];
  const voices = catalog.some((v) => v.id === bot.voice) ? catalog : [{ id: bot.voice, name: bot.voice }, ...catalog];
  const speeds = opts.speeds.includes(bot.voiceSpeed) ? opts.speeds : [...opts.speeds, bot.voiceSpeed].sort((a, b) => a - b);

  return (
    <div className="panel-card">
      {opts.providers.length > 1 && (
        <div className="panel-row panel-row--setting">
          <span>Provider</span>
          <MiniSelect label="Voice provider" value={bot.voiceProvider} disabled={changingVoice} onChange={(voiceProvider) => save({ voiceProvider })}
            options={opts.providers.map((p) => ({ value: p.id, label: p.name, disabled: !p.available, hint: p.available ? undefined : 'No key' }))} />
        </div>
      )}
      {provider && provider.models.length > 1 && (
        <div className="panel-row panel-row--setting">
          <span>Model</span>
          <MiniSelect label="Voice model" value={bot.voiceModel} disabled={changingVoice} options={provider.models.map((m) => ({ value: m, label: m }))} onChange={(voiceModel) => save({ voiceModel })} />
        </div>
      )}
      <div className="panel-row panel-row--setting">
        <span>Voice</span>
        <fieldset className="voice-setting__right" disabled={changingVoice}>
          {provider?.previews && <button type="button" className="voice-preview" onClick={preview} disabled={previewing} title={`Hear ${bot.name}'s voice`}>{previewing ? 'Playing…' : 'Preview'}</button>}
          <MiniSelect label="Voice" value={bot.voice} options={voices.map((v) => ({ value: v.id, label: v.name }))} onChange={(voice) => save({ voice })} />
        </fieldset>
      </div>
      <div className="panel-row panel-row--setting">
        <span>Speed</span>
        <MiniSelect label="Speed" value={bot.voiceSpeed} options={speeds.map((s) => ({ value: s, label: speedLabel(s) }))} onChange={(voiceSpeed) => save({ voiceSpeed })} />
      </div>
      <div className="panel-row panel-row--setting">
        <span>Language</span>
        <MiniSelect label="Language" value={bot.voiceLanguage} options={opts.languages.map((l) => ({ value: l.code, label: l.name }))} onChange={(voiceLanguage) => save({ voiceLanguage })} />
      </div>
      <button type="button" className={`panel-row panel-row--action panel-row--call${inCall ? ' is-active' : ''}`} disabled={changingVoice && !inCall} onClick={() => (inCall ? endCall() : startCall(bot.id))}>
        <Icon name="voice_a" size={14} opacity={inCall ? 1 : 0.56} /> {inCall ? 'End voice chat' : 'Start voice chat'}
      </button>
      {error && <div className="voice-error">{error}</div>}
    </div>
  );
}

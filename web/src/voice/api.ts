import type { VoiceOptions } from '@shared/types';

export type { VoiceOptions };

let optionsPromise: Promise<VoiceOptions> | null = null;

export const voiceApi = {
  options: () => (optionsPromise ??= fetch('/api/voice/options', { credentials: 'include' }).then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json() as Promise<VoiceOptions>;
  }).catch((e) => { optionsPromise = null; throw e; })),
  /** Plays a short sample of a voice, to its end. */
  async preview(p: { botId: string; voice?: string; speed?: number; language?: string }): Promise<void> {
    const res = await fetch('/api/voice/preview', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) });
    if (!res.ok) throw new Error('Preview unavailable');
    const url = URL.createObjectURL(await res.blob());
    try {
      const audio = new Audio(url);
      await new Promise((done, fail) => {
        audio.onended = done;
        audio.onerror = () => fail(new Error('Preview unavailable'));
        audio.play().catch(fail);
      });
    } finally { URL.revokeObjectURL(url); }
  },
  async transcribe(blob: Blob, language?: string, botId?: string): Promise<string> {
    const fd = new FormData();
    if (language) fd.append('language', language);
    if (botId) fd.append('botId', botId);
    const ext = blob.type.includes('ogg') ? 'ogg' : blob.type.includes('mp4') ? 'm4a' : 'webm';
    fd.append('file', blob, `dictation.${ext}`);
    const res = await fetch('/api/voice/stt', { method: 'POST', credentials: 'include', body: fd });
    if (!res.ok) {
      let msg = 'Transcription failed';
      try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
      throw new Error(msg);
    }
    return ((await res.json()) as { text: string }).text;
  },
};

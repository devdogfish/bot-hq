// A voice call with an Agent, in the same LiveKit room, call service and Bot as a call from Quantself (Quantself ADR 0173).
// The Agent's side (its names, attributes, and who ends a call how) is described in Quantself's
// agents/shared/hermes-modules/calls/README.md. LiveKit does sound, reconnects and the end for both sides; this is the glue.
import { create } from 'zustand';
import type { LocalAudioTrack, RemoteParticipant, Room } from 'livekit-client';
import type { CallAccess } from '@shared/types';
import { micErrorMessage } from '../voice/audio';

interface CallState {
  status: 'idle' | 'connecting' | 'live' | 'error';
  botId: string | null;
  muted: boolean;
  /** The Agent's voice is silenced on this device. */
  speakerOff: boolean;
  error: string | null;
  startedAt: number | null;
}

const IDLE: CallState = { status: 'idle', botId: null, muted: false, speakerOff: false, error: null, startedAt: null };
export const useCall = create<CallState>(() => IDLE);
export const isCallActive = (s: CallState) => s.status === 'connecting' || s.status === 'live';

/** The Agent has to be in the room within this time after it was called. */
const ANSWER_MS = 8000;
/** An Agent that ends a call deletes the room; one that only leaves has crashed, and the room would stay open. */
const LEFT_MS = 2000;
const MIC = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

/** Who ended the call, in the words of Quantself's call report; `goodbye`, `owner_gone` and `failed` are the Agent's own. */
type EndedBy = 'owner' | 'goodbye' | 'owner_gone' | 'failed' | 'no_answer' | 'agent_gone' | 'room_closed' | 'connection';
const PROBLEM: Partial<Record<EndedBy, string>> = {
  owner_gone: 'Call dropped',
  failed: 'The Agent’s voice stopped working',
  no_answer: 'No answer',
  agent_gone: 'The Agent dropped out of the call',
  connection: 'Call dropped',
};

/** Not in the page's own bundle. A chat with a call button loads it ahead, so that a first call does not wait for the download. */
export const loadLivekit = () => import('livekit-client');

/** Whether the browser opens the microphone without asking. Safari never says so, and asks on every visit. */
const micAllowed = () => navigator.permissions.query({ name: 'microphone' }).then(({ state }) => state === 'granted', () => false);

class Call {
  over = false;
  private access?: CallAccess;
  private room?: Room;
  private mic?: LocalAudioTrack;
  /** Plays the Agent. Safari lets only an element play that was started by a press, so it is made and started with the call. */
  private readonly speaker = document.createElement('audio');
  /** The browser refused to play the Agent's voice, and the speaker shows as off for that. */
  private blocked = false;
  private said?: EndedBy;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly pressedAt = Date.now();
  private readonly steps: Partial<Record<'answered' | 'connected' | 'agentIn' | 'firstWord' | 'ended', number>> = {};

  constructor(readonly botId: string) {}

  async start() {
    void this.speaker.play().catch(() => {}); // still within the press; there is nothing to hear yet
    document.body.append(this.speaker);
    window.addEventListener('pagehide', this.leavePage);
    useCall.setState({ ...IDLE, status: 'connecting', botId: this.botId });
    const library = loadLivekit();
    const asked = library.then((lk) => lk.createLocalAudioTrack(MIC));
    const [mic, room] = await Promise.allSettled([
      asked,
      // While the browser still asks, nobody is called: the Agent would talk to an Owner who can't answer.
      micAllowed().then(async (allowed) => { if (!allowed) await asked; return this.join(library); }),
    ]);
    if (mic.status === 'fulfilled') this.mic = mic.value;
    if (this.over) return this.release();
    if (mic.status === 'rejected') return this.end('failed', micErrorMessage(mic.reason));
    if (room.status === 'rejected') return this.end('connection', (room.reason as Error).message);
    if (useCall.getState().muted) await this.mic!.mute();
    await this.room!.localParticipant.publishTrack(this.mic!).catch(() => this.end('connection'));
  }

  private async join(library: ReturnType<typeof loadLivekit>) {
    if (this.over) return;
    this.access = await post<CallAccess>('/api/calls', { botId: this.botId });
    this.mark('answered');
    if (this.over) return this.tellEnd('owner'); // hung up before Quantself had answered
    const lk = await library;
    if (this.over) return;
    const room = this.room = new lk.Room();
    this.listen(room, lk);
    this.expect('no_answer', ANSWER_MS);
    await room.connect(this.access.url, this.access.token).catch(() => { throw new Error('Could not reach the call service.'); });
    this.mark('connected');
    if (this.agent) this.agentHere();
  }

  private listen(room: Room, { RoomEvent, DisconnectReason, Track }: typeof import('livekit-client')) {
    const byAgent = (p: { identity: string }) => p.identity === this.access!.agent;
    room
      .on(RoomEvent.ParticipantConnected, (p) => { if (byAgent(p)) this.agentHere(); })
      .on(RoomEvent.ParticipantDisconnected, (p) => { if (byAgent(p)) this.expect('agent_gone', LEFT_MS); })
      .on(RoomEvent.TrackSubscribed, (track, _publication, p) => {
        if (!byAgent(p) || track.kind !== Track.Kind.Audio) return;
        track.attach(this.speaker);
        this.speaker.muted = useCall.getState().speakerOff;
      })
      .on(RoomEvent.TrackUnsubscribed, (track) => { track.detach(); })
      // The browser wants a click before it plays sound: show the speaker as off, so the next press on it is that click.
      .on(RoomEvent.AudioPlaybackStatusChanged, (canPlay) => {
        if (canPlay !== this.blocked) return;
        this.blocked = !canPlay;
        useCall.setState({ speakerOff: !canPlay });
      })
      .on(RoomEvent.ParticipantAttributesChanged, (changed, p) => {
        if (!byAgent(p)) return;
        this.hearFirstWord();
        if (changed['bot.end']) this.said = changed['bot.end'] as EndedBy;
      })
      .on(RoomEvent.Disconnected, (reason) => this.end(this.said ?? (reason === DisconnectReason.ROOM_DELETED ? 'room_closed' : 'connection')));
  }

  get agent(): RemoteParticipant | undefined { return this.access && this.room?.remoteParticipants.get(this.access.agent); }

  private agentHere() {
    clearTimeout(this.timer);
    this.mark('agentIn');
    this.hearFirstWord(); // it may be talking already
    if (useCall.getState().status === 'connecting') useCall.setState({ status: 'live', startedAt: Date.now() });
  }

  private hearFirstWord() { if (this.agent?.attributes['lk.agent.state'] === 'speaking') this.mark('firstWord'); }

  /** Ends the call after `ms`, unless the Agent is there by then. */
  private expect(reason: EndedBy, ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.end(reason), ms);
  }

  async setMuted(muted: boolean) { await (muted ? this.mic?.mute() : this.mic?.unmute()); }

  setSpeakerOff(off: boolean) {
    if (!off) void this.room?.startAudio().catch(() => {});
    this.speaker.muted = off; // not volume 0: iOS ignores the volume a page sets
  }

  /** How loud the Agent is right now, 0 to 1. */
  level() { return this.agent?.audioLevel ?? 0; }

  end(by: EndedBy, message = PROBLEM[by]) {
    if (this.over) return;
    this.over = true;
    this.mark('ended');
    this.release();
    if (this.access) this.tellEnd(by);
    if (current === this) current = null;
    useCall.setState(message ? { ...IDLE, status: 'error', botId: this.botId, error: message } : IDLE);
    if (message) setTimeout(() => { if (!current && useCall.getState().error === message) useCall.setState(IDLE); }, 6000);
  }

  /** Quantself deletes the room, which ends the call for the Agent too. Sent so that it outlives a closing page. */
  private tellEnd(endedBy: EndedBy) {
    void fetch(`/api/calls/${this.access!.id}/end`, {
      method: 'POST', credentials: 'include', keepalive: true, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endedBy, steps: this.steps }),
    }).catch((e) => console.warn('[call] end failed', e));
  }

  private release() {
    clearTimeout(this.timer);
    window.removeEventListener('pagehide', this.leavePage);
    this.mic?.stop();
    this.speaker.remove();
    void this.room?.disconnect();
  }

  private leavePage = () => this.end('owner');
  private mark(step: keyof Call['steps']) { this.steps[step] ??= Date.now() - this.pressedAt; }
}

let current: Call | null = null;

/** Calls a Bot. A call that runs with another one ends first. */
export function startCall(botId: string) {
  if (current?.botId === botId) return;
  current?.end('owner');
  current = new Call(botId);
  void current.start();
}

export const endCall = () => current?.end('owner');
export const dismissCallError = () => { if (!current) useCall.setState(IDLE); };
export const agentLevel = () => current?.level() ?? 0;

export function toggleMute() {
  const muted = !useCall.getState().muted;
  useCall.setState({ muted });
  void current?.setMuted(muted);
}

export function toggleSpeaker() {
  const speakerOff = !useCall.getState().speakerOff;
  useCall.setState({ speakerOff });
  current?.setSpeakerOff(speakerOff);
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(path, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const answer = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(answer.error ?? 'Could not start the call.');
  return answer;
}

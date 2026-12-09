import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { Bot } from '@shared/types';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { botVars } from '../lib/colors';
import { screenSize } from '../lib/computer';
import { configApi } from '../lib/configApi';
import { useSelectedBot, useStore } from '../store';
import { Icon } from './Icon';
import { EMPTY_FRAME, isMacPlatform, MAC_KEYBOARD_LOCK_CODES, pixelGrid, readCmdAsCtrl, ScreenStream, translateKeyDown, translateKeyUp, writeCmdAsCtrl, type DesktopStreamOwner, type Placement, type StreamFrame, type StreamListener } from '@quantself/agent-screen/desktop';

export type ScreenMode = 'watch' | 'control';
type Phase = 'live' | 'switching' | 'waking' | 'idle' | 'paused' | 'error';

interface ScreenProps {
  bot: Bot;
  /** 'panel' is the small live view in the details panel; 'stage' is the large view. */
  variant: 'panel' | 'stage';
  initialMode?: ScreenMode;
  /** Replaces "You're driving" under the frame, e.g. a sign-in the person has to finish. */
  hint?: string | null;
  /** Show a placeholder while the large view has this screen. */
  paused?: boolean;
  /** Panel only: the person asked for the large view, in this mode. */
  onExpand?: (mode: ScreenMode) => void;
  onModeChange?: (mode: ScreenMode) => void;
}

const WATCH_GRACE_MS = 60_000;

type ScreenRegistration = NonNullable<ReturnType<typeof useStore.getState>['computer']>['screens'][number];
class ScreenEntry implements DesktopStreamOwner {
  readonly watch = new ScreenStream(this, 'watch');
  readonly control = new ScreenStream(this, 'control');
  snapshot: HTMLCanvasElement | null = null;
  timer: ReturnType<typeof setTimeout> | undefined;

  constructor(readonly botId: string, readonly registration: ScreenRegistration) {}

  url(mode: ScreenMode) {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    return `${proto}://${location.host}/api/bots/${this.botId}/screen?mode=${mode}`;
  }

  /** Watch stays down while the Owner drives; control already shows the screen. */
  suspended(mode: ScreenMode) {
    return mode === 'watch' && this.control.attached;
  }

  retain() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  release() {
    this.retain();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.watch.stop();
    }, WATCH_GRACE_MS);
  }
}

const screenEntries = new Map<string, ScreenEntry>();

function tabIsVisible() {
  return document.visibilityState === 'visible';
}

function disposeScreen(entry: ScreenEntry) {
  entry.retain();
  entry.watch.stop();
  entry.control.stop();
  entry.snapshot = null;
  screenEntries.delete(entry.botId);
}

function sameScreen(a: ScreenRegistration, b: ScreenRegistration | undefined) {
  return a.screenId === b?.screenId && a.revision === b.revision;
}

function getScreen(registration: ScreenRegistration) {
  const previous = screenEntries.get(registration.botId);
  if (previous && sameScreen(previous.registration, registration)) return previous;
  if (previous) disposeScreen(previous);
  const entry = new ScreenEntry(registration.botId, registration);
  screenEntries.set(entry.botId, entry);
  return entry;
}

// Both viewer surfaces can be absent. Warm the signed-in selection independently of their mounts.
let selectedScreen: ScreenEntry | undefined;
function prewarmSelection(state: ReturnType<typeof useStore.getState>, previous?: ReturnType<typeof useStore.getState>) {
  if (state.user?.id !== previous?.user?.id) {
    for (const entry of screenEntries.values()) disposeScreen(entry);
    selectedScreen = undefined;
  }
  if (previous && state.user?.id === previous.user?.id &&
      state.selectedBotId === previous.selectedBotId && state.computer === previous.computer) return;
  if (state.computer !== previous?.computer) {
    for (const entry of screenEntries.values()) {
      const registration = state.computer?.screens.find((screen) => screen.botId === entry.botId);
      if (!sameScreen(entry.registration, registration)) disposeScreen(entry);
    }
  }
  const registration = state.user && state.computer?.screens.find((screen) => screen.botId === state.selectedBotId);
  const next = registration ? getScreen(registration) : undefined;
  if (selectedScreen === next) return;
  if (selectedScreen && screenEntries.get(selectedScreen.botId) === selectedScreen) selectedScreen.release();
  selectedScreen = next;
  next?.retain();
  if (tabIsVisible()) next?.watch.start(true);
}
const stopPrewarming = useStore.subscribe(prewarmSelection);
prewarmSelection(useStore.getState());

function syncWatchVisibility() {
  if (tabIsVisible()) selectedScreen?.watch.start(true);
  else for (const entry of screenEntries.values()) entry.watch.stop();
}
document.addEventListener('visibilitychange', syncWatchVisibility);

import.meta.hot?.dispose(() => {
  stopPrewarming();
  document.removeEventListener('visibilitychange', syncWatchVisibility);
  for (const entry of screenEntries.values()) disposeScreen(entry);
});

/** A panel preview or native-pixel stage for the Agent computer. */
export function ComputerScreen({ bot, variant, initialMode = 'watch', hint, paused = false, onExpand, onModeChange }: ScreenProps) {
  const computer = useStore((s) => s.computer);
  const userId = useStore((s) => s.user?.id);
  const frameRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const streamRef = useRef<HTMLDivElement>(null);
  const snapshotRef = useRef<HTMLDivElement>(null);
  const activeStream = useRef<ScreenStream | null>(null);

  const [mode, setMode] = useState<ScreenMode>(initialMode);
  const [frame, setFrame] = useState<StreamFrame>(EMPTY_FRAME);
  const [fullscreen, setFullscreen] = useState(false);
  const [visible, setVisible] = useState(tabIsVisible);
  const [dpr, setDpr] = useState(() => window.devicePixelRatio || 1);
  const [pan, setPan] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [mac] = useState(() => isMacPlatform(navigator as Navigator & { userAgentData?: { platform?: string } }));
  const [cmdAsCtrl, setCmdAsCtrl] = useState(readCmdAsCtrl);
  const [locked, setLocked] = useState(false);
  /** Text the Agent copied that the browser wouldn't let us put on the Owner's clipboard. */
  const [agentCopy, setAgentCopy] = useState<string | null>(null);

  const screen = computer?.screens.find((s) => s.botId === bot.id);
  const { width, height } = frame.size ?? screenSize(computer, bot.id, bot.isPrimary);
  const driving = mode === 'control';
  const large = variant === 'stage' || fullscreen;
  const { conn, clipped, snapshot } = frame;
  const screenId = screen?.screenId;
  const screenRevision = screen?.revision;

  useEffect(() => {
    const update = () => setVisible(tabIsVisible());
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);

  useEffect(() => {
    const on = () => setFullscreen(!!frameRef.current && document.fullscreenElement === frameRef.current);
    document.addEventListener('fullscreenchange', on);
    return () => document.removeEventListener('fullscreenchange', on);
  }, []);

  useEffect(() => {
    const query = window.matchMedia(`(resolution: ${dpr}dppx)`);
    const update = () => setDpr(window.devicePixelRatio || 1);
    query.addEventListener('change', update);
    window.addEventListener('resize', update);
    return () => {
      query.removeEventListener('change', update);
      window.removeEventListener('resize', update);
    };
  }, [dpr]);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    const body = bodyRef.current;
    if (!large || !frame || !body) return;
    const grid = pixelGrid(dpr);
    // Align the rounded frame itself so the browser doesn't resample its clipped contents.
    const align = () => {
      const outer = frame.getBoundingClientRect();
      const inner = body.getBoundingClientRect();
      const x = outer.left + (outer.width - inner.width) / 2;
      const y = outer.top + (outer.height - inner.height) / 2;
      body.style.left = `${Math.round(x / grid) * grid - x}px`;
      body.style.top = `${Math.round(y / grid) * grid - y}px`;
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(frame);
    observer.observe(body);
    window.addEventListener('resize', align);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', align);
      body.style.left = body.style.top = '';
    };
  }, [dpr, fullscreen, large]);

  const placement = useRef<Placement | null>(null);
  useLayoutEffect(() => {
    const target = streamRef.current;
    if (!target) return;
    placement.current = { target, native: large, dpr, pan };
    activeStream.current?.layout(placement.current);
  }, [large, dpr, pan]);

  useLayoutEffect(() => {
    if (!userId || screenId === undefined || paused || !visible || !placement.current) {
      setFrame(EMPTY_FRAME);
      return;
    }
    const entry = getScreen({ botId: bot.id, screenId, revision: screenRevision });
    // Save the watch frame for the switch and stop its background decoding while driving.
    if (mode === 'control') entry.watch.stop();
    const stream = entry[mode];
    const update: StreamListener = setFrame;
    activeStream.current = stream;
    if (mode === 'control') stream.onClipboard = (text) => copyFromAgent.current(text);
    stream.attach(placement.current, update);
    stream.start(true);
    return () => {
      activeStream.current = null;
      stream.onClipboard = null;
      stream.detach(update);
      if (mode === 'control') {
        stream.stop();
        if (tabIsVisible() && (selectedScreen === entry || entry.watch.attached)) entry.watch.start(true);
      }
    };
  }, [userId, bot.id, screenId, screenRevision, mode, paused, visible]);

  useLayoutEffect(() => {
    const host = snapshotRef.current;
    const view = viewRef.current;
    if (!snapshot || !host || !view || paused || screenId === undefined || conn === 'connected') return;
    const canvas = document.createElement('canvas');
    canvas.className = 'screen__cached-frame';
    canvas.width = snapshot.width;
    canvas.height = snapshot.height;
    canvas.getContext('2d')?.drawImage(snapshot, 0, 0);
    const size = () => {
      const scale = large ? 1 / dpr : Math.min(1 / dpr, view.clientWidth / canvas.width, view.clientHeight / canvas.height);
      const w = canvas.width * scale;
      const h = canvas.height * scale;
      Object.assign(canvas.style, {
        position: 'absolute', width: `${w}px`, height: `${h}px`,
        left: `${large ? 0 : Math.max(0, (view.clientWidth - w) / 2)}px`,
        top: `${large ? 0 : Math.max(0, (view.clientHeight - h) / 2)}px`,
      });
    };
    host.append(canvas);
    size();
    const observer = new ResizeObserver(size);
    observer.observe(view);
    return () => {
      observer.disconnect();
      canvas.remove();
    };
  }, [snapshot, dpr, large, paused, screenId, conn]);

  useEffect(() => {
    if (mode === 'control' && conn === 'connected') activeStream.current?.focus();
  }, [mode, conn]);

  // Mac shortcuts while driving: Cmd acts as Ctrl on the Agent, and Cmd+V pastes the Owner's text there.
  const cmdAsCtrlRef = useRef(cmdAsCtrl);
  cmdAsCtrlRef.current = cmdAsCtrl;
  useEffect(() => {
    const frame = frameRef.current;
    if (!driving || !frame) return;
    let pasteFallback: ReturnType<typeof setTimeout> | undefined;
    let fellBackAt = -Infinity;
    // Only keys aimed at this screen; the rest of the page keeps its own shortcuts.
    const ours = (e: Event) => e.target instanceof Node && frame.contains(e.target);
    const options = () => ({ mac, cmdAsCtrl: cmdAsCtrlRef.current, held: activeStream.current?.held() });
    const down = (e: KeyboardEvent) => {
      if (!ours(e)) return;
      // macOS sends no keyup for keys released while Cmd is down; lift them now so none stick.
      if (e.metaKey && mac && cmdAsCtrlRef.current) activeStream.current?.releaseKeys({ exceptModifiers: true });
      const action = translateKeyDown(e, options());
      if (action.kind === 'pass') return;
      // Capture phase on window runs before noVNC's canvas listener.
      e.stopPropagation();
      if (action.kind === 'browser') return;
      if (action.kind === 'paste') {
        // Leave the default so the browser fires paste. Without one, paste the Agent's own clipboard.
        clearTimeout(pasteFallback);
        pasteFallback = setTimeout(() => {
          fellBackAt = performance.now();
          activeStream.current?.paste(null);
        }, 300);
        return;
      }
      e.preventDefault();
      if (action.kind === 'send') activeStream.current?.sendKeys(action.keys);
    };
    const up = (e: KeyboardEvent) => {
      if (!ours(e) || translateKeyUp(e, options()).kind !== 'drop') return;
      e.stopPropagation();
      e.preventDefault();
    };
    const paste = (e: ClipboardEvent) => {
      if (!ours(e)) return;
      clearTimeout(pasteFallback);
      e.preventDefault();
      e.stopPropagation();
      // A paste event that lands after the fallback already sent Ctrl+V would paste twice.
      if (performance.now() - fellBackAt < 2000) { fellBackAt = -Infinity; return; }
      activeStream.current?.paste(e.clipboardData?.getData('text/plain') || null);
    };
    // No stuck keys on the Agent when the Owner switches apps or tabs, or clicks away, mid-chord.
    const release = (e?: Event) => { if (!e || e.target === window || ours(e)) activeStream.current?.releaseKeys(); };
    const hidden = () => { if (!tabIsVisible()) release(); };
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up, true);
    window.addEventListener('paste', paste, true);
    window.addEventListener('blur', release, true);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      clearTimeout(pasteFallback);
      window.removeEventListener('keydown', down, true);
      window.removeEventListener('keyup', up, true);
      window.removeEventListener('paste', paste, true);
      window.removeEventListener('blur', release, true);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, [driving, mac]);

  // Full screen + control: ask the browser for keys it otherwise keeps (Cmd+T, Cmd+W, Esc…).
  const keyboard = (navigator as Navigator & { keyboard?: { lock?(codes?: string[]): Promise<void>; unlock?(): void } }).keyboard;
  useEffect(() => {
    if (!driving || !fullscreen || !keyboard?.lock) return;
    let active = true;
    keyboard.lock(mac ? [...MAC_KEYBOARD_LOCK_CODES] : undefined).then(() => { if (active) setLocked(true); }, () => {});
    return () => {
      active = false;
      keyboard.unlock?.();
      setLocked(false);
      activeStream.current?.releaseKeys();
    };
  }, [driving, fullscreen, keyboard, mac]);

  const copyFromAgent = useRef<(text: string) => void>(() => {});
  copyFromAgent.current = (text) => {
    const copied = () => { setAgentCopy(null); setNote(`Copied from ${bot.name}’s computer`); };
    if (!navigator.clipboard?.writeText) { setAgentCopy(text); return; }
    // A remote copy usually lands after the key press's activation has expired; then offer a button.
    navigator.clipboard.writeText(text).then(copied, () => setAgentCopy(text));
  };
  const copyAgentText = () => {
    if (!agentCopy) return;
    const text = agentCopy;
    (navigator.clipboard?.writeText(text) ?? Promise.reject(new Error('no clipboard'))).then(
      () => { setAgentCopy(null); setNote(`Copied from ${bot.name}’s computer`); },
      () => setNote('Your browser blocked the copy.'),
    );
    activeStream.current?.focus();
  };
  useEffect(() => { if (!driving) setAgentCopy(null); }, [driving]);

  const toggleCmdAsCtrl = () => {
    const next = !cmdAsCtrl;
    setCmdAsCtrl(next);
    writeCmdAsCtrl(next);
    activeStream.current?.focus();
  };

  useEffect(() => { onModeChange?.(mode); }, [mode]); // eslint-disable-line react-hooks/exhaustive-deps

  const handBack = useCallback(() => {
    setPan(false);
    setMode('watch');
    // The bot carries on either way; this only tells it sooner.
    configApi.handback(bot.id).catch(() => {});
  }, [bot.id]);

  // The panel view is too small to drive: control there only exists in full screen, and ends with it.
  const modeRef = useRef(mode);
  modeRef.current = mode;
  useEffect(() => {
    if (variant === 'panel' && !fullscreen && modeRef.current === 'control') handBack();
  }, [variant, fullscreen, handBack]);

  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(null), 4000);
    return () => clearTimeout(timer);
  }, [note]);

  let phase: Phase;
  if (paused) phase = 'paused';
  else if (computer && !screen) phase = 'idle';
  else if (conn === 'error' || conn === 'disconnected') phase = 'error';
  else if (conn === 'connected') phase = 'live';
  else phase = snapshot ? 'switching' : 'waking';

  const takeControl = () => {
    if (variant === 'panel' && !fullscreen) onExpand?.('control');
    else setMode('control');
  };
  const retry = () => activeStream.current?.reconnect();
  const toggleFullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else frameRef.current?.requestFullscreen().catch(() => setNote('Full screen isn’t available here.'));
  };
  const canFullscreen = typeof document !== 'undefined' && document.fullscreenEnabled;
  const preview = variant === 'panel' && !fullscreen;
  const mascot = large ? 64 : 40;
  const canTakeControl = phase === 'live';
  const hasControls = driving || large;
  const panning = large && clipped && (!driving || pan);
  let keyHint: string | null = null;
  if (driving && phase === 'live') {
    if (locked) keyHint = 'Hold Esc to leave full screen';
    // Only browsers with keyboard lock get those keys in full screen, and only while ⌘ acts as Ctrl.
    else if (!fullscreen && canFullscreen && keyboard?.lock && (!mac || cmdAsCtrl)) keyHint = `Full screen sends ${mac ? '⌘T, ⌘W' : 'Ctrl+T, Ctrl+W'} to ${bot.name}`;
  }
  const style = {
    ...botVars(bot.avatarColor),
    '--screen-width': `${width / dpr}px`,
    '--screen-height': `${height / dpr}px`,
  } as CSSProperties;

  return (
    <div
      ref={frameRef}
      className={`screen screen--${variant} is-${phase}${driving ? ' is-driving' : ''}${fullscreen ? ' is-fullscreen' : ''}${hasControls ? ' has-controls' : ''}${panning ? ' is-panning' : ''}`}
      style={style}
    >
      <div ref={bodyRef} className="screen__body">
        <div ref={viewRef} className="screen__view" style={large ? undefined : { aspectRatio: `${width} / ${height}` }}>
          <div className="screen__canvas">
            <div ref={streamRef} className="screen__stream" />
            <div ref={snapshotRef} className="screen__snapshot" aria-hidden />
          </div>
          {canTakeControl && !driving && !panning && (
            <button type="button" className="screen__takeover" onClick={takeControl} aria-label={`Take control of ${bot.name}’s computer`} />
          )}

          {phase === 'live' && !driving && (
            <span className="screen__badge" aria-hidden>
              <BotAvatarFor bot={bot} size={16} />
              <span>Live</span>
              <i className="screen__live-dot" />
            </span>
          )}

          {phase === 'waking' && (
            <div className="screen__state is-waking" role="status">
              <span className="screen__sweep" aria-hidden />
              <span className="screen__mascot is-bobbing"><BotAvatarFor bot={bot} size={mascot} /></span>
              <span className="screen__label">Connecting to {bot.name}’s screen…</span>
            </div>
          )}
          {phase === 'switching' && (
            <span className="screen__note" role="status">Reconnecting…</span>
          )}
          {phase === 'idle' && (
            <div className="screen__state">
              <span className="screen__mascot"><BotAvatarFor bot={bot} size={mascot} /></span>
              <span className="screen__text">Register a screen in Agent connection settings</span>
            </div>
          )}
          {phase === 'paused' && (
            <div className="screen__state">
              <span className="screen__text">Open in the large view</span>
            </div>
          )}
          {phase === 'error' && (
            <div className="screen__state" role="alert">
              <span className="screen__text">
                {conn === 'disconnected' ? 'The screen disconnected' : `Couldn’t reach ${bot.name}’s screen`}
              </span>
              <button type="button" className="screen__action" onClick={retry}>Retry</button>
            </div>
          )}

          {note && !(preview && canTakeControl && !driving) && <span className="screen__note" role="status">{note}</span>}
          {canTakeControl && !driving && preview && (
            <div className={`screen__pill${note ? ' is-pinned' : ''}`} role="toolbar" aria-label="Screen controls">
              {note && <span className="screen__pill-text" role="status">{note}</span>}
              <div className="screen__seg" role="group" aria-label="Who is using the screen">
                <button type="button" className="screen__seg-btn" onClick={() => onExpand?.('watch')}>Open</button>
                <button type="button" className="screen__seg-btn" aria-pressed="false" onClick={takeControl}>Take control</button>
              </div>
              {canFullscreen && (
                <>
                  <span className="screen__pill-rule" aria-hidden />
                  <button type="button" className="screen__pill-icon" onClick={toggleFullscreen} aria-label="Full screen" title="Full screen">
                    <Icon name="expand" size={15} />
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {hasControls && (
          <div className="screen__chin">
            <span className="screen__chin-text" role="status">
              {driving && phase === 'live' && <i className="screen__ping" aria-hidden />}
              <span>{phase === 'live' ? driving ? hint || 'You have control' : 'Watching' : ''}</span>
              {keyHint && <span className="screen__chin-hint">{keyHint}</span>}
            </span>
            <span className="screen__chin-actions">
              {driving && clipped && (
                <button type="button" className="screen__pan" aria-pressed={pan} onClick={() => setPan(!pan)}>
                  Pan screen
                </button>
              )}
              {driving && agentCopy && (
                <button type="button" className="screen__pan" onClick={copyAgentText}>Copy to my clipboard</button>
              )}
              {driving && mac && (
                <button type="button" className="screen__pan" aria-pressed={cmdAsCtrl} onClick={toggleCmdAsCtrl}
                  title={`Cmd acts as Ctrl on ${bot.name}’s computer`}>⌘ as Ctrl</button>
              )}
              {canFullscreen && (
                <button type="button" className="screen__chin-icon" onClick={toggleFullscreen} aria-label={fullscreen ? 'Leave full screen' : 'Full screen'} title={fullscreen ? 'Leave full screen' : 'Full screen'}>
                  <Icon name={fullscreen ? 'shrink' : 'expand'} size={15} />
                </button>
              )}
              {driving ? (
                <button type="button" className="screen__handback" onClick={handBack}>Return control</button>
              ) : (
                <button type="button" className="screen__handback" onClick={takeControl} disabled={!canTakeControl}
                  aria-label={panning ? `Take control of ${bot.name}’s computer` : undefined}>Take control</button>
              )}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

/** The full-size computer pane, opened from the chat menu or the details panel. */
export function ComputerViewer() {
  const bot = useSelectedBot();
  const initialMode = useStore((s) => s.viewerMode);
  const hint = useStore((s) => s.viewerHint);
  const set = useStore((s) => s.set);
  const [mode, setMode] = useState<ScreenMode>(initialMode);
  const botId = bot?.id;
  const currentMode = useRef(mode);
  currentMode.current = mode;
  useEffect(() => () => {
    if (currentMode.current === 'control' && botId) configApi.handback(botId).catch(() => {});
  }, [botId]);

  const close = useCallback(() => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    set({ viewerOpen: false, viewerMode: 'watch', viewerHint: null });
  }, [set]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      // While driving, Escape belongs to the remote desktop. In full screen the browser uses it to leave.
      if (e.key === 'Escape' && mode === 'watch' && !document.fullscreenElement) { e.preventDefault(); close(); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [mode, close]);

  const onModeChange = useCallback((m: ScreenMode) => {
    setMode(m);
    // A hint belongs to one stretch of driving; it goes once the person hands back.
    set(m === 'watch' ? { viewerMode: m, viewerHint: null } : { viewerMode: m });
  }, [set]);

  if (!bot) return null;

  return (
    <aside className="viewer" aria-label={`${bot.name}’s computer`} style={botVars(bot.avatarColor)}>
      <div className="viewer__top">
        <div className="viewer__title">
          <BotAvatarFor bot={bot} size={24} />
          <span>{bot.name}’s computer</span>
        </div>
        <button type="button" className="viewer__close" onClick={close} aria-label="Close computer"><Icon name="close" /></button>
      </div>
      <div className="viewer__stage">
        <ComputerScreen key={bot.id} bot={bot} variant="stage" initialMode={initialMode} hint={hint} onModeChange={onModeChange} />
      </div>
    </aside>
  );
}

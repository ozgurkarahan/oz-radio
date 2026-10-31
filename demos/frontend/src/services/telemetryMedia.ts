export interface MediaHandle {
  category: 'podcast' | 'video';
  kind: 'audio' | 'video';
}

export type MediaEnd = 'ended' | 'stop' | 'replaced' | 'switch' | 'error' | 'pagehide';

export interface MediaSample {
  at: number;
  position: number;
  duration: number;
  rate: number;
  running: boolean;
  seeking: boolean;
}

/** Ranges are kept only in memory. Replays add time, not additional distinct coverage. */
export class PlaybackAccounting {
  activeSeconds = 0;
  duration = 0;
  private ranges: [number, number][] = [];
  private previous: MediaSample | null = null;

  resetSample(): void { this.previous = null; }

  sample(next: MediaSample): void {
    const previous = this.previous;
    this.previous = next;
    if (Number.isFinite(next.duration) && next.duration > 0 && next.duration <= 86400) this.duration = next.duration;
    if (!previous || !previous.running || next.seeking || previous.seeking) return;
    const wall = (next.at - previous.at) / 1000;
    const delta = next.position - previous.position;
    if (!Number.isFinite(wall) || !Number.isFinite(delta) || !Number.isFinite(previous.rate)
      || wall <= 0 || delta <= 0 || previous.rate <= 0) return;
    // A jump larger than plausible playback is a seek, including one whose event arrived late.
    if (delta > wall * previous.rate + 0.25) return;
    this.activeSeconds = Math.min(86400, this.activeSeconds + Math.min(wall, delta / previous.rate));
    const start = Math.max(0, previous.position);
    const end = this.duration > 0 ? Math.min(next.position, this.duration) : next.position;
    if (end <= start) return;
    const sorted = [...this.ranges, [start, end] as [number, number]].sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const range of sorted) {
      const last = merged[merged.length - 1];
      if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
      else merged.push([...range]);
    }
    // Bound memory even for adversarial seeking. Dropped ranges only undercount.
    this.ranges = merged.slice(0, 512);
  }

  get coverage(): number {
    if (this.duration <= 0) return 0;
    const covered = this.ranges.reduce((sum, [a, b]) => sum + Math.max(0, Math.min(b, this.duration) - a), 0);
    return Math.min(1, covered / this.duration);
  }
}

interface Playback {
  handle: MediaHandle;
  element: HTMLMediaElement | null;
  accounting: PlaybackAccounting;
  running: boolean;
  ordinal?: number;
  samples: number;
}

type Send = (props: Record<string, unknown>) => void;

export function createMediaObserver(send: Send, allowed: () => boolean) {
  const players = new Map<MediaHandle, Playback>();
  const elements = new WeakMap<HTMLMediaElement, Playback>();
  let ordinal = 0;
  let wasAllowed = allowed();

  const reset = (p: Playback) => {
    p.accounting = new PlaybackAccounting();
    p.running = false;
    p.ordinal = undefined;
    p.samples = 0;
  };

  const discard = () => { for (const p of players.values()) reset(p); };
  const permitted = () => {
    const next = allowed();
    if (next !== wasAllowed) { discard(); wasAllowed = next; }
    return next;
  };

  const sample = (p: Playback, seeking = false) => {
    const el = p.element;
    if (!el) return;
    p.accounting.sample({
      at: performance.now(), position: el.currentTime, duration: el.duration, rate: el.playbackRate,
      running: p.running && !el.paused && !el.ended && !el.error && el.readyState >= 2
        && (p.handle.kind === 'video' || (!el.muted && el.volume > 0)),
      seeking: seeking || el.seeking,
    });
  };

  const emit = (p: Playback, phase: 'start' | 'checkpoint' | 'end', reason?: MediaEnd, ended = false) => {
    if (!p.ordinal || !permitted()) return;
    if (phase === 'checkpoint' && p.samples >= 4) return;
    if (p.samples >= 5) return;
    p.samples += 1;
    send({
      category: p.handle.category, kind: p.handle.kind, attempt: p.ordinal, sample: p.samples, phase,
      active_s: Math.floor(p.accounting.activeSeconds),
      covered_pct: Math.floor(p.accounting.coverage * 10000) / 100,
      ...(p.accounting.duration > 0 ? { duration_s: Math.ceil(p.accounting.duration) } : {}),
      ended, completed: ended && p.accounting.duration > 0 && p.accounting.coverage >= 0.9,
      ...(reason ? { reason } : {}),
    });
  };

  const startIfProgressed = (p: Playback) => {
    if (p.ordinal || p.accounting.activeSeconds <= 0 || ordinal >= 8) return;
    p.ordinal = ++ordinal;
    emit(p, 'start');
  };

  const finish = (p: Playback, reason: MediaEnd, ended = false) => {
    if (permitted()) { sample(p); startIfProgressed(p); emit(p, 'end', reason, ended); }
    reset(p);
  };

  const onEvent = (event: Event) => {
    if (!(event.target instanceof HTMLMediaElement)) return;
    const p = elements.get(event.target);
    if (!p || !permitted()) return;
    const el = event.target;
    if (event.type === 'playing') p.running = true;
    const resetting = ['seeking', 'emptied', 'loadstart', 'abort'].includes(event.type);
    sample(p, resetting);
    startIfProgressed(p);
    if (event.type === 'ended') {
      finish(p, 'ended', el.ended && Number.isFinite(el.duration) && el.duration > 0);
      return;
    }
    if (['pause', 'waiting', 'seeking', 'emptied', 'loadstart', 'abort', 'error'].includes(event.type)) {
      p.running = false;
      p.accounting.resetSample();
      if (event.type === 'pause') emit(p, 'checkpoint');
    }
    if (event.type === 'seeked') {
      p.accounting.resetSample();
      p.running = !el.paused && el.readyState >= 3;
      sample(p);
    }
    if (event.type === 'timeupdate' && !p.running && !el.paused && !el.seeking && el.readyState >= 3) {
      p.running = true;
      sample(p);
    }
  };

  const events = ['playing', 'timeupdate', 'pause', 'waiting', 'seeking', 'seeked', 'ended',
    'emptied', 'loadstart', 'abort', 'error', 'ratechange', 'volumechange', 'durationchange'];
  for (const name of events) document.addEventListener(name, onEvent, { capture: true, passive: true });

  return {
    bind(handle: MediaHandle, element: HTMLMediaElement | null) {
      let p = players.get(handle);
      if (!p) {
        p = { handle, element: null, accounting: new PlaybackAccounting(), running: false, samples: 0 };
        players.set(handle, p);
      }
      if (p.element === element) return;
      if (p.element) {
        if (permitted()) sample(p);
        elements.delete(p.element);
      }
      p.element = element;
      p.running = false;
      p.accounting.resetSample();
      if (element) elements.set(element, p);
    },
    unregister(handle: MediaHandle) {
      const p = players.get(handle);
      if (!p) return;
      finish(p, 'stop');
      if (p.element) elements.delete(p.element);
      players.delete(handle);
    },
    finish(handle: MediaHandle, reason: MediaEnd) {
      const p = players.get(handle);
      if (p) finish(p, reason);
    },
    finishFormat(category: MediaHandle['category'], kind: MediaHandle['kind'], reason: MediaEnd) {
      for (const p of players.values()) if (p.handle.category === category && p.handle.kind === kind) finish(p, reason);
    },
    checkpoint() {
      if (!permitted()) return;
      for (const p of players.values()) { sample(p); startIfProgressed(p); emit(p, 'checkpoint'); }
    },
    endPage() { for (const p of players.values()) finish(p, 'pagehide'); },
    isMeasured: (el: HTMLMediaElement) => elements.has(el),
    discard,
  };
}

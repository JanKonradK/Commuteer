// Live data provider (#147): one poller for every live feed.
// - radar every 20 s, boards every 60 s (only while a board is mounted), weather hourly;
// - errors back off 20 -> 40 -> 80 -> 160 s (interval x 2^n, capped at x8), reset on success;
// - paused while the document is hidden; coming back (#035 `onResume`) refreshes at once;
// - never two concurrent fetches of the same feed: a refresh joins the one in flight.

import { useEffect, useRef } from "react";
import { onResume } from "../lib/resume";

export const RADAR_INTERVAL_MS = 20_000;
export const BOARDS_INTERVAL_MS = 60_000;
export const WEATHER_INTERVAL_MS = 3_600_000;
export const MAX_BACKOFF_FACTOR = 8;

export type FeedName = "radar" | "boards" | "weather" | (string & {});

interface Feed {
  name: FeedName;
  intervalMs: number;
  run: () => Promise<unknown>;
  consumers: number;
  failures: number;
  inFlight: Promise<void> | null;
  timer: ReturnType<typeof setTimeout> | null;
  lastRunAt: number | null;
}

export interface LiveDataDeps {
  doc?: Document | null;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (t: ReturnType<typeof setTimeout>) => void;
}

/** Delay before the next poll after `failures` consecutive errors. */
export function backoffDelay(intervalMs: number, failures: number): number {
  return intervalMs * Math.min(MAX_BACKOFF_FACTOR, 2 ** Math.max(0, failures));
}

export class LiveDataPoller {
  private feeds = new Map<FeedName, Feed>();
  private readonly doc: Document | null;
  private readonly setTimer: NonNullable<LiveDataDeps["setTimer"]>;
  private readonly clearTimer: NonNullable<LiveDataDeps["clearTimer"]>;
  private readonly now: () => number;
  private unbind: (() => void) | null = null;
  private paused = false;

  constructor(deps: LiveDataDeps = {}) {
    this.doc = deps.doc === undefined ? (typeof document !== "undefined" ? document : null) : deps.doc;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t));
    this.now = deps.now ?? Date.now;
  }

  private hidden(): boolean {
    return this.paused || this.doc?.visibilityState === "hidden";
  }

  private bind(): void {
    if (this.unbind || !this.doc) return;
    const doc = this.doc;
    const onHide = () => {
      if (doc.visibilityState === "hidden") for (const f of this.feeds.values()) this.cancel(f);
    };
    doc.addEventListener("visibilitychange", onHide);
    // #035: back from the background -> refresh everything now instead of waiting.
    const offResume = onResume(() => void this.refreshAll(), doc);
    this.unbind = () => {
      doc.removeEventListener("visibilitychange", onHide);
      offResume();
    };
  }

  /**
   * Register a consumer of `name` (radar, boards, weather...). The feed polls while it has
   * at least one consumer; the returned function unregisters. The first consumer fixes
   * `run` and `intervalMs`; later ones share them.
   */
  subscribe(name: FeedName, run: () => Promise<unknown>, intervalMs: number): () => void {
    this.bind();
    let f = this.feeds.get(name);
    if (!f) {
      f = { name, intervalMs, run, consumers: 0, failures: 0, inFlight: null, timer: null, lastRunAt: null };
      this.feeds.set(name, f);
    } else {
      f.run = run; // latest closure (fresh state) wins
    }
    f.consumers++;
    if (f.consumers === 1) void this.refresh(name);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const feed = this.feeds.get(name);
      if (!feed) return;
      feed.consumers--;
      if (feed.consumers <= 0) {
        this.cancel(feed);
        this.feeds.delete(name);
      }
    };
  }

  /** Fetch `name` now (joining a fetch already in flight), then reschedule. */
  refresh(name: FeedName): Promise<void> {
    const f = this.feeds.get(name);
    if (!f) return Promise.resolve();
    if (f.inFlight) return f.inFlight;
    if (this.hidden()) return Promise.resolve();
    this.cancel(f);
    const p = (async () => {
      try {
        f.lastRunAt = this.now();
        await f.run();
        f.failures = 0;
      } catch {
        f.failures++;
      } finally {
        f.inFlight = null;
        this.schedule(f);
      }
    })();
    f.inFlight = p;
    return p;
  }

  refreshAll(): Promise<void> {
    return Promise.all([...this.feeds.keys()].map((n) => this.refresh(n))).then(() => undefined);
  }

  /** Pause or resume all polling (e.g. the map tab hidden, #064). Resuming refreshes now. */
  setPaused(on: boolean): void {
    this.paused = on;
    if (on) for (const f of this.feeds.values()) this.cancel(f);
    else void this.refreshAll();
  }

  /** Introspection for tests and diagnostics. */
  state(name: FeedName): { consumers: number; failures: number; inFlight: boolean; scheduled: boolean; nextDelayMs: number } | null {
    const f = this.feeds.get(name);
    if (!f) return null;
    return {
      consumers: f.consumers,
      failures: f.failures,
      inFlight: !!f.inFlight,
      scheduled: !!f.timer,
      nextDelayMs: backoffDelay(f.intervalMs, f.failures),
    };
  }

  destroy(): void {
    for (const f of this.feeds.values()) this.cancel(f);
    this.feeds.clear();
    this.unbind?.();
    this.unbind = null;
  }

  private schedule(f: Feed): void {
    if (this.feeds.get(f.name) !== f || f.consumers <= 0 || this.hidden()) return;
    this.cancel(f);
    f.timer = this.setTimer(() => {
      f.timer = null;
      void this.refresh(f.name);
    }, backoffDelay(f.intervalMs, f.failures));
  }

  private cancel(f: Feed): void {
    if (f.timer) this.clearTimer(f.timer);
    f.timer = null;
  }
}

/** The app's shared poller. */
export const liveData = new LiveDataPoller();

/**
 * Poll `name` while the component is mounted and `enabled`. `run` may change every render;
 * the latest one is used without resubscribing.
 */
export function useLiveFeed(
  name: FeedName,
  run: () => Promise<unknown>,
  intervalMs: number,
  enabled = true,
  poller: LiveDataPoller = liveData,
): () => Promise<void> {
  const ref = useRef(run);
  ref.current = run;
  useEffect(() => {
    if (!enabled) return;
    return poller.subscribe(name, () => ref.current(), intervalMs);
  }, [name, intervalMs, enabled, poller]);
  return () => poller.refresh(name);
}

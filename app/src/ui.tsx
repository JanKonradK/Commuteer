// Shared UI pieces: auto-refresh, the route bar with refresh, and a two-time trip line.

import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Icon, type IconName } from "./icons";
import { fmtCountdown } from "./lib/format";
import { dublinParts, secondsIntoDay } from "./lib/serviceClock";
import { clock } from "./lib/predict";
import { hapticSelect } from "./lib/haptics";
import { isReducedMotion } from "./motion/useReducedMotion";

export const REFRESH_MS = 60_000;
/** Live bus data refreshes every 60 s on the server; checking every 30 s picks it up soon after. */
export const LIVE_REFRESH_MS = 30_000;

const visible = () => document.visibilityState !== "hidden";

// Shared clock buckets by intervalMs (#288): stops while hidden so the phone is not woken up
// just to redraw a screen nobody can see. 1 s only for hero/island when < 2 min, else 30 s.
interface ClockBucket {
  listeners: Set<() => void>;
  timer?: ReturnType<typeof setInterval>;
}
const clockBuckets = new Map<number, ClockBucket>();
let visibilityBound = false;

const startBucket = (intervalMs: number, bucket: ClockBucket) => {
  if (bucket.timer) clearInterval(bucket.timer);
  bucket.timer = undefined;
  if (visible() && bucket.listeners.size) {
    bucket.timer = setInterval(() => bucket.listeners.forEach((f) => f()), intervalMs);
  }
};

const onClockVisibility = () => {
  for (const [intervalMs, bucket] of clockBuckets) {
    if (bucket.timer) clearInterval(bucket.timer);
    bucket.timer = undefined;
    if (visible() && bucket.listeners.size) {
      bucket.listeners.forEach((f) => f());
      startBucket(intervalMs, bucket);
    }
  }
};

/** Keep feed ages and countdowns moving between network refreshes (#288). */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const step = Math.max(500, Math.round(intervalMs));
    const update = () => setNow(Date.now());
    let bucket = clockBuckets.get(step);
    if (!bucket) {
      bucket = { listeners: new Set() };
      clockBuckets.set(step, bucket);
    }
    bucket.listeners.add(update);
    if (!visibilityBound) {
      visibilityBound = true;
      document.addEventListener("visibilitychange", onClockVisibility);
    }
    if (bucket.listeners.size === 1) startBucket(step, bucket);
    return () => {
      bucket!.listeners.delete(update);
      if (!bucket!.listeners.size) {
        if (bucket!.timer) clearInterval(bucket!.timer);
        clockBuckets.delete(step);
      }
      if (!clockBuckets.size && visibilityBound) {
        visibilityBound = false;
        document.removeEventListener("visibilitychange", onClockVisibility);
      }
    };
  }, [intervalMs]);
  return now;
}

/**
 * Runs `load` now, every `intervalMs` while the app is visible, and on demand.
 * Nothing runs while the app is in the background; it catches up when reopened.
 *
 * A dependency change keeps the previous `data` on screen while the new request runs
 * (#071, no blank "Loading…" flash); `refreshing` is true meanwhile. Data is cleared only
 * when `resetKey` changes (e.g. different route endpoints), where old data would mislead.
 */
export function useAutoRefresh<T>(load: () => Promise<T>, deps: unknown[], intervalMs = REFRESH_MS, resetKey?: string) {
  const [data, setData] = useState<T | null>(null);
  const [at, setAt] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const every = useRef(intervalMs);
  const restart = useRef<(() => void) | null>(null);
  const lastKey = useRef(resetKey);

  // `deps` comes from the caller: whatever the load function reads (e.g. chosen stops).
  const run = useCallback(async () => {
    const id = ++request.current;
    setLoading(true);
    try {
      const result = await load();
      if (id !== request.current) return;
      setData(result);
      setAt(Date.now());
      setError(null);
    } catch (e) {
      if (id !== request.current) return;
      setError(e instanceof Error ? e.message : "Something went wrong");
    } finally {
      if (id === request.current) setLoading(false);
    }
  }, deps);

  useEffect(() => {
    if (lastKey.current !== resetKey) {
      lastKey.current = resetKey;
      setData(null);
      setAt(null);
    }
    setError(null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!visible()) return; // stop until the app is visible again
        void run();
        schedule();
      }, every.current);
    };
    const onVisible = () => {
      if (!visible()) return;
      void run();
      schedule();
    };
    restart.current = schedule;
    void run();
    schedule();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      ++request.current;
      clearTimeout(timer);
      restart.current = null;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [run]);

  // A new interval takes effect straight away, without reloading.
  useEffect(() => {
    if (every.current === intervalMs) return;
    every.current = intervalMs;
    restart.current?.();
  }, [intervalMs]);

  // What was loaded for another key is never shown under the new one, not even for one frame.
  const own = lastKey.current === resetKey ? data : null;
  return { data: own, at, loading, error, refresh: run, setData, refreshing: loading && own !== null };
}

/** "09:05" from a timestamp, in the same 24-hour style as every other time in the app. */
export function wallClock(ms: number): string {
  const d = dublinParts(ms);
  return `${String(d.hour).padStart(2, "0")}:${String(d.minute).padStart(2, "0")}`;
}

/** "Updated 09:05", or a warning when the last refresh failed. */
export function UpdatedText(props: { at: number | null; loading: boolean; stale: boolean }) {
  const time = props.at ? wallClock(props.at) : "";
  return (
    <span className={`status ${props.stale ? "stale" : ""}`}>
      {props.loading ? "Updating…" : time && (props.stale ? `Offline · last update ${time}` : `Updated ${time}`)}
    </span>
  );
}

/** Calm refresh (#299): one 360° turn per completed fetch instead of an infinite spin. */
export function RefreshButton(props: { loading: boolean; onRefresh: () => void }) {
  const wasLoading = useRef(props.loading);
  const [turns, setTurns] = useState(0);
  useEffect(() => {
    if (wasLoading.current && !props.loading) setTurns((t) => t + 1);
    wasLoading.current = props.loading;
  }, [props.loading]);
  return (
    <button
      className={`icon-button refresh btn${props.loading ? " busy" : ""}`}
      aria-label="Refresh"
      aria-busy={props.loading || undefined}
      onClick={props.onRefresh}
      disabled={props.loading}
    >
      <span className="refresh-rotor" style={{ transform: `rotate(${turns * 360}deg)` }}>
        <Icon name="refresh" size={20} />
      </span>
    </button>
  );
}

/** The From / swap / To box at the top of a screen, with an optional button beside it (refresh). */
export function RouteBar(props: { from: ReactNode; to?: ReactNode; onSwap: () => void; side?: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [turns, setTurns] = useState(0);
  const swap = () => {
    props.onSwap();
    setTurns((t) => t + 1);
    void hapticSelect();
    if (isReducedMotion()) return;
    // The two names trade places: each starts where the other was.
    requestAnimationFrame(() => {
      const [a, b] = [box.current?.firstElementChild, box.current?.lastElementChild] as (HTMLElement | null | undefined)[];
      if (!a?.animate || !b) return;
      const d = b.offsetTop - a.offsetTop;
      const timing = { duration: 460, easing: "cubic-bezier(0.3, 1.35, 0.5, 1)" };
      a.animate([{ transform: `translateY(${d}px)`, opacity: 0.4 }, { transform: "none", opacity: 1 }], timing);
      b.animate([{ transform: `translateY(${-d}px)`, opacity: 0.4 }, { transform: "none", opacity: 1 }], timing);
    });
  };
  return (
    <div className={`routebar ${props.side ? "" : "solo"}`}>
      <div ref={box} className={`route-box ${props.to ? "" : "single"}`}>
        {props.from}
        <button className="icon-button round swap" aria-label="Swap direction" onClick={swap}>
          <span className="swap-rotor" style={{ transform: `rotate(${turns * 180}deg)` }}>
            <Icon name="swap" size={22} />
          </span>
        </button>
        {props.to}
      </div>
      {props.side}
    </div>
  );
}

type Options = readonly (readonly [value: string, name: string])[];

/**
 * A dropdown whose chosen value wraps onto several lines. Android's own dropdown shows
 * only one line, so the name is shown as text and the real dropdown sits invisibly on top:
 * tapping still opens the normal Android picker.
 */
export function WrapSelect(props: { label: string; value: string; options: Options; onChange: (value: string) => void }) {
  const name = props.options.find(([v]) => v === props.value)?.[1] ?? props.value;
  return (
    <span className="wrap-select">
      <span className="wrap-value">{name}</span>
      <Icon name="chevron" size={16} />
      <select aria-label={props.label} value={props.value} onChange={(e) => props.onChange(e.target.value)}>
        {props.options.map(([value, option]) => (
          <option key={value} value={value}>
            {option}
          </option>
        ))}
      </select>
    </span>
  );
}

/** A From or To picker inside the route box. The whole field is the tap target. */
export function RouteSelect(props: { label: "From" | "To"; value: string; options: Options; onChange: (value: string) => void }) {
  return (
    <label className="route-field">
      {/* Left of the swap arrows is "from", right is "to": the label is for screen readers. */}
      <span className="route-label sr-only">{props.label}</span>
      <WrapSelect {...props} />
    </label>
  );
}

const changed = (a: number, b: number) => Math.round(a / 60) !== Math.round(b / 60);

/** A time, with the timetable time struck through when the live estimate differs. */
export function Time(props: { s: number; scheduledS?: number; className?: string }) {
  return (
    <span className="time">
      <span className={props.className}>{clock(props.s)}</span>
      {props.scheduledS !== undefined && changed(props.s, props.scheduledS) && <s>{clock(props.scheduledS)}</s>}
    </span>
  );
}

/** "now" / "in 12 min" / "in 2 h 5 min" (#282). */
export function countdown(seconds: number): string {
  return fmtCountdown(seconds);
}

export function secondsSinceMidnight(d = new Date()): number {
  return Math.floor(secondsIntoDay(d)); // Irish time, like the timetable, wherever the phone is
}

/** "in 12 min / 09:10 ——→ 09:55": the countdown is the only label it needs. */
export function Times(props: {
  departS: number;
  arriveS: number;
  scheduledDepartS: number;
  scheduledArriveS: number;
  nowS?: number; // seconds since midnight; shows "in 12 min" next to Leave
  departLabel?: string;
  arriveLabel?: string;
  live?: boolean; // times from the live feed get a small green dot
}) {
  return (
    <div className={`times${props.live ? " live" : ""}`}>
      <div>
        {(props.departLabel || props.nowS !== undefined) && (
          <small>
            {props.departLabel}
            {props.nowS !== undefined && (
              <span className={`countdown${props.departS - props.nowS <= 10 * 60 ? " urgent" : ""}`}>
                {fmtCountdown(props.departS - props.nowS)}
              </span>
            )}
          </small>
        )}
        <Time s={props.departS} scheduledS={props.scheduledDepartS} className="big" />
      </div>
      <span className="track" aria-hidden />
      <div className="arr">
        {props.arriveLabel && <small>{props.arriveLabel}</small>}
        <Time s={props.arriveS} scheduledS={props.scheduledArriveS} className="big" />
      </div>
    </div>
  );
}

export type ChipTone = "good" | "warn" | "ok" | "bad" | "accent" | "neutral" | "none";

/** Colour for a live delay in minutes (null = no live data). */
export function delayTone(delayMin: number | null): "good" | "ok" | "bad" | "none" {
  if (delayMin === null) return "none";
  return delayMin <= 1 ? "good" : delayMin <= 5 ? "ok" : "bad";
}

/** Unified chip system (#261): good / warn / bad / accent / neutral (+ ok/none aliases). */
export function Chip(props: {
  tone: ChipTone;
  icon?: IconName;
  title?: string;
  className?: string;
  children: React.ReactNode;
}) {
  const toneClass = props.tone === "warn" ? "warn ok" : props.tone === "neutral" ? "neutral none" : props.tone;
  return (
    <span className={`chip ${toneClass}${props.className ? ` ${props.className}` : ""}`} title={props.title}>
      {props.icon && <Icon name={props.icon} size={14} />}
      {props.children}
    </span>
  );
}

/** True when the failure looks like a network/offline condition rather than a source error (#269). */
export function isOfflineError(error: string | null | undefined): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  if (!error) return false;
  return /\b(offline|network|failed to fetch|load failed|networkerror)\b/i.test(error);
}

/** Distinct offline banner vs source-failure banner with retry (#269). */
export function StatusBanner(props: {
  source: string;
  error: string | null;
  at?: number | null;
  onRetry?: () => void;
}) {
  if (!props.error) return null;
  const offline = isOfflineError(props.error);
  const time = props.at ? wallClock(props.at) : "";
  return (
    <div className={`status-banner ${offline ? "offline" : "source-error"}`} role="status">
      <Icon name={offline ? "offline" : "alert"} size={16} />
      <span className="status-banner-text">
        {offline
          ? time
            ? `Offline · last update ${time}`
            : "Offline · showing saved timetable"
          : `${props.source} not responding`}
      </span>
      {props.onRetry && (
        <button type="button" className="small-btn btn" onClick={props.onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}

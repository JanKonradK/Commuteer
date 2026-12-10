// One shared requestAnimationFrame loop (#234) for marker glide, odometers and springs.
// Subscribers return `false` once they are at rest; when none remain the loop stops, so an
// idle app schedules no frames at all. It also pauses while the document is hidden or the
// map tab is inactive (#064), and offers an end-of-frame queue to batch DOM writes such as
// Leaflet `setLatLng` calls.

/** Called once per frame. Return `false` to unsubscribe (at rest); anything else keeps it. */
export type FrameCallback = (dtMs: number, nowMs: number) => boolean | void;

const IDEAL_FRAME_MS = 1000 / 60;
/** Cap one step so a long stall (tab switch, GC) never makes springs jump. */
const MAX_DT_MS = 64;

const subscribers = new Set<FrameCallback>();
let afterFrame: (() => void)[] = [];
let rafId: number | null = null;
let lastNow: number | null = null;
let manualPause = false;
let frames = 0;
let visibilityBound = false;

function hidden(): boolean {
  return typeof document !== "undefined" && document.hidden === true;
}

function paused(): boolean {
  return manualPause || hidden();
}

function schedule(): void {
  if (rafId !== null || paused() || (subscribers.size === 0 && afterFrame.length === 0)) return;
  if (typeof requestAnimationFrame !== "function") return;
  rafId = requestAnimationFrame(tick);
}

function tick(now: number): void {
  rafId = null;
  frames++;
  let dt = lastNow === null ? IDEAL_FRAME_MS : now - lastNow;
  if (!(dt > 0)) dt = IDEAL_FRAME_MS;
  dt = Math.min(dt, MAX_DT_MS);
  lastNow = now;
  for (const cb of [...subscribers]) {
    if (!subscribers.has(cb)) continue;
    let keep: boolean | void = true;
    try {
      keep = cb(dt, now);
    } catch (err) {
      subscribers.delete(cb);
      console.error(err);
      continue;
    }
    if (keep === false) subscribers.delete(cb);
  }
  const batch = afterFrame;
  afterFrame = [];
  for (const fn of batch) fn();
  if (subscribers.size === 0) lastNow = null;
  schedule();
}

function bindVisibility(): void {
  if (visibilityBound || typeof document === "undefined") return;
  visibilityBound = true;
  document.addEventListener("visibilitychange", () => {
    if (hidden()) stop();
    else schedule();
  });
}

function stop(): void {
  if (rafId !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
  rafId = null;
  lastNow = null;
}

/** Run `cb` every frame until it returns `false` or the returned function is called. */
export function subscribeFrame(cb: FrameCallback): () => void {
  bindVisibility();
  subscribers.add(cb);
  schedule();
  return () => {
    subscribers.delete(cb);
  };
}

/** Queue a DOM write to run once at the end of the next frame (batches `setLatLng`). */
export function onFrameEnd(fn: () => void): void {
  bindVisibility();
  afterFrame.push(fn);
  schedule();
}

/** Pause the loop while the map tab is inactive; subscribers resume where they were. */
export function setFrameLoopPaused(on: boolean): void {
  manualPause = on;
  if (paused()) stop();
  else schedule();
}

/** Introspection for tests and the #150 perf probe. */
export function frameLoopStats(): { subscribers: number; running: boolean; paused: boolean; frames: number } {
  return { subscribers: subscribers.size, running: rafId !== null, paused: paused(), frames };
}

/** Test helper: drop every subscriber and reset counters. */
export function resetFrameLoop(): void {
  stop();
  subscribers.clear();
  afterFrame = [];
  manualPause = false;
  frames = 0;
}

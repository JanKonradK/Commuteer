// The one spring integrator (#232): semi-implicit Euler at fixed 1/120 s substeps, driven by
// the shared frame loop (#234). No dependency. Presets: `snappy` (sheet, pill), `gentle`
// (marker glide, island) and `bouncy` (toast, ring).
import { subscribeFrame } from "./frameLoop";
import { isReducedMotion } from "./useReducedMotion";

export interface SpringParams {
  stiffness: number;
  damping: number;
  mass?: number;
  /** Initial velocity in units per second. */
  velocity?: number;
  /** Close and slow enough to stop, for springs that move pixels rather than parts of one. */
  rest?: { x: number; v: number };
}

export const SPRINGS = {
  snappy: { stiffness: 420, damping: 38 },
  gentle: { stiffness: 170, damping: 26 },
  bouncy: { stiffness: 300, damping: 20 },
} as const satisfies Record<string, SpringParams>;

export type SpringPreset = keyof typeof SPRINGS;

export const SUBSTEP_S = 1 / 120;
export const REST_EPSILON = 0.01;

export interface SpringState {
  x: number;
  v: number;
}

export function resolveSpring(p: SpringPreset | SpringParams): SpringParams {
  return typeof p === "string" ? SPRINGS[p] : p;
}

/** Damping that makes a spring critically damped (fastest settle with no overshoot). */
export function criticalDamping(stiffness: number, mass = 1): number {
  return 2 * Math.sqrt(stiffness * mass);
}

/** One semi-implicit Euler substep: velocity first, then position from the new velocity. */
export function substep(s: SpringState, target: number, p: SpringParams, h = SUBSTEP_S): SpringState {
  const m = p.mass ?? 1;
  const a = (-p.stiffness * (s.x - target) - p.damping * s.v) / m;
  const v = s.v + a * h;
  return { x: s.x + v * h, v };
}

export function atRest(s: SpringState, target: number, eps = REST_EPSILON): boolean {
  return Math.abs(s.x - target) < eps && Math.abs(s.v) < eps;
}

/** Simulate from `from` to `to` until rest (or `maxS`). Samples one entry per substep. */
export function simulateSpring(
  from: number,
  to: number,
  preset: SpringPreset | SpringParams,
  maxS = 10,
): { xs: number[]; restS: number } {
  const p = resolveSpring(preset);
  let s: SpringState = { x: from, v: p.velocity ?? 0 };
  const xs = [from];
  const maxSteps = Math.ceil(maxS / SUBSTEP_S);
  for (let i = 1; i <= maxSteps; i++) {
    s = substep(s, to, p);
    xs.push(s.x);
    if (atRest(s, to)) return { xs: [...xs.slice(0, -1), to], restS: i * SUBSTEP_S };
  }
  return { xs, restS: maxS };
}

/**
 * CSS `linear()` easing sampled from a 0→1 spring (#231 `--ease-spring`), `points` stops
 * evenly spaced over the time the spring takes to come to rest.
 */
export function sampleSpringLinear(stiffness: number, damping: number, points = 24): string {
  const { xs } = simulateSpring(0, 1, { stiffness, damping });
  const last = xs.length - 1;
  const stops: string[] = [];
  for (let i = 0; i < points; i++) {
    const t = (i / (points - 1)) * last;
    const lo = Math.floor(t);
    const hi = Math.min(last, lo + 1);
    const x = xs[lo] + (xs[hi] - xs[lo]) * (t - lo);
    stops.push(fmt(i === 0 ? 0 : i === points - 1 ? 1 : x));
  }
  return `linear(${stops.join(", ")})`;
}

/** Duration in ms of the spring behind `sampleSpringLinear` (pair with the token). */
export function springDurationMs(stiffness: number, damping: number): number {
  return Math.round(simulateSpring(0, 1, { stiffness, damping }).restS * 1000);
}

function fmt(n: number): string {
  const r = Math.round(n * 1000) / 1000;
  return Object.is(r, -0) ? "0" : String(r);
}

export type FrameHandler = (x: number, v: number, done: boolean) => void;

export interface AnimateOptions {
  /** Override the reduced-motion check (defaults to `isReducedMotion()`). */
  reducedMotion?: boolean;
  /** Initial velocity in units per second (overrides the preset's). */
  velocity?: number;
}

/**
 * Spring `from` → `to`, calling `onFrame` each frame on the shared loop. Under reduced
 * motion it resolves in a single frame at the target. Returns `cancel()`.
 */
export function animate(
  from: number,
  to: number,
  preset: SpringPreset | SpringParams,
  onFrame: FrameHandler,
  opts: AnimateOptions = {},
): () => void {
  const p = resolveSpring(preset);
  const reduced = opts.reducedMotion ?? isReducedMotion();
  let s: SpringState = { x: from, v: opts.velocity ?? p.velocity ?? 0 };
  let carry = 0;
  let live = true;
  const unsubscribe = subscribeFrame((dtMs) => {
    if (!live) return false;
    if (reduced || (from === to && s.v === 0)) {
      live = false;
      onFrame(to, 0, true);
      return false;
    }
    carry += dtMs / 1000;
    while (carry >= SUBSTEP_S) {
      s = substep(s, to, p);
      carry -= SUBSTEP_S;
      if (atRest(s, to)) {
        live = false;
        onFrame(to, 0, true);
        return false;
      }
    }
    onFrame(s.x, s.v, false);
    return true;
  });
  return () => {
    live = false;
    unsubscribe();
  };
}

/**
 * A retargetable spring value: `to()` keeps the current velocity, so a fling or a second
 * tap continues smoothly instead of restarting from rest.
 */
export class SpringValue {
  private cancel: (() => void) | null = null;
  private v = 0;
  private target = 0;
  /** Where it is drawn: between two steps when the screen's frames fall there (90 and 120 Hz). */
  private seen: number;

  constructor(
    private x: number,
    private preset: SpringPreset | SpringParams,
    private readonly onUpdate: (x: number, done: boolean) => void,
  ) {
    this.seen = x;
  }

  get value(): number {
    return this.seen;
  }

  get velocity(): number {
    return this.v;
  }

  get animating(): boolean {
    return this.cancel !== null;
  }

  /** Spring to `target`, optionally with a new initial velocity (units/s). */
  to(target: number, opts: AnimateOptions & { preset?: SpringPreset | SpringParams } = {}): void {
    if (opts.preset) this.preset = opts.preset;
    this.target = target;
    if (opts.velocity !== undefined) this.v = opts.velocity;
    if (opts.reducedMotion ?? isReducedMotion()) {
      this.stop();
      this.cancel = animate(target, target, this.preset, () => { this.cancel = null; this.jump(target); }, { velocity: 0, reducedMotion: true });
      return;
    }
    // Already on its way: only the target changes, so no frame is lost.
    if (this.cancel) return;
    let carry = 0;
    this.cancel = subscribeFrame((dtMs) => {
      const p = resolveSpring(this.preset);
      let s: SpringState = { x: this.x, v: this.v };
      let done = s.x === this.target && s.v === 0;
      for (carry += dtMs / 1000; carry >= SUBSTEP_S && !done; carry -= SUBSTEP_S) {
        s = substep(s, this.target, p);
        done = p.rest ? Math.abs(s.x - this.target) < p.rest.x && Math.abs(s.v) < p.rest.v : atRest(s, this.target);
      }
      this.x = done ? this.target : s.x;
      this.v = done ? 0 : s.v;
      if (done) this.cancel = null;
      this.seen = done ? this.x : this.x + this.v * carry;
      this.onUpdate(this.seen, done);
      return !done;
    });
  }

  /** Move what is shown by `dx` at once and head for `target`, without losing speed. */
  shift(dx: number, target: number): void {
    this.x += dx;
    this.seen += dx;
    this.onUpdate(this.seen, false);
    this.to(target);
  }

  /** Set the value immediately with no animation. */
  jump(x: number): void {
    this.stop();
    this.x = this.seen = x;
    this.v = 0;
    this.onUpdate(x, true);
  }

  stop(): void {
    this.x = this.seen;
    this.cancel?.();
    this.cancel = null;
  }
}

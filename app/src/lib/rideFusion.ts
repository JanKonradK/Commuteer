// Along-route ride fusion (#158): a 1-D α-β filter over [s metres, v m/s] fed by bus GPS
// (σ = 15 m + v·age) and phone fixes (σ = accuracy), with gains from the variance ratio and
// 3σ innovation gating. Same predict/update interface a Kalman filter would use (#342 decides).
// Also: dwell detection (#159), delay trend (#162) and offline dead-reckoning (#183).

export const BUS_SIGMA_BASE_M = 15;
/** Process noise: velocity uncertainty growth, m/s per √s. */
export const PROCESS_Q = 2.5;
export const GATE_SIGMAS = 3;
/** After this many consecutive rejections the filter re-anchors (it lost the bus, not the other way round). */
export const MAX_REJECTIONS = 4;
export const MAX_SPEED_MPS = 35;

export const DWELL_SPEED_MPS = 1;
export const DWELL_RADIUS_M = 30;
export const DWELL_MIN_MS = 8_000;

export const OFFLINE_LABEL = "Offline estimate";
/** Uncertainty grows this much faster while dead-reckoning offline. */
export const OFFLINE_WIDEN = 2;

export type MeasurementKind = "bus" | "phone";

export interface Measurement {
  kind: MeasurementKind;
  /** Along-route position, metres. */
  s: number;
  /** When the measurement was taken (epoch ms). */
  t: number;
  /** Bus GPS report age in seconds at `t`. */
  ageS?: number;
  /** Phone accuracy, metres. */
  accuracyM?: number;
}

export interface FusionState {
  s: number;
  v: number;
  t: number;
  /** Position variance, m². */
  varS: number;
  updates: number;
  rejections: number;
  atStop: boolean;
  dwellSince: number | null;
  offline: boolean;
  label: string | null;
}

export function initFusion(s: number, t: number, v = 0): FusionState {
  return { s, v, t, varS: 1e8, updates: 0, rejections: 0, atStop: false, dwellSince: null, offline: false, label: null };
}

export function measurementSigma(m: Measurement, v: number): number {
  if (m.kind === "bus") return BUS_SIGMA_BASE_M + Math.abs(v) * Math.max(0, m.ageS ?? 0);
  return Math.max(3, m.accuracyM ?? 30);
}

/** Advance to time `t` (constant velocity; held while dwelling). */
export function predict(st: FusionState, t: number): FusionState {
  const dt = Math.max(0, (t - st.t) / 1000);
  if (dt === 0) return st;
  const widen = st.offline ? OFFLINE_WIDEN : 1;
  const v = st.atStop ? 0 : st.v;
  return { ...st, s: st.s + v * dt, t, varS: st.varS + (PROCESS_Q * widen) ** 2 * dt * Math.max(1, dt) };
}

export interface UpdateResult {
  state: FusionState;
  accepted: boolean;
  innovation: number;
  sigma: number;
}

/** One α-β update. The first fix anchors, the second initialises velocity, then gains + gating. */
export function update(prev: FusionState, m: Measurement): UpdateResult {
  const dtS = Math.max(0.001, (m.t - prev.t) / 1000);
  const st = predict(prev, Math.max(prev.t, m.t));
  const sigmaM = measurementSigma(m, st.v);
  const innovation = m.s - st.s;
  const sigma = Math.sqrt(sigmaM ** 2 + Math.min(st.varS, 1e7));
  const base = { ...st, offline: false, label: null };

  if (st.updates === 0) {
    return { state: { ...base, s: m.s, varS: sigmaM ** 2, updates: 1, rejections: 0 }, accepted: true, innovation, sigma };
  }
  if (st.updates === 1) {
    const v = clampV((m.s - prev.s) / dtS);
    return {
      state: { ...base, s: m.s, v: st.atStop ? 0 : v, varS: sigmaM ** 2, updates: 2, rejections: 0 },
      accepted: true,
      innovation,
      sigma,
    };
  }
  if (Math.abs(innovation) > GATE_SIGMAS * sigma) {
    const rejections = st.rejections + 1;
    if (rejections >= MAX_REJECTIONS) {
      // Re-anchor: start again from this measurement.
      return { state: { ...initFusion(m.s, st.t), updates: 1, varS: sigmaM ** 2 }, accepted: true, innovation, sigma };
    }
    return { state: { ...st, rejections }, accepted: false, innovation, sigma };
  }
  const alpha = st.varS / (st.varS + sigmaM ** 2);
  const beta = (alpha * alpha) / (2 - alpha);
  const v = st.atStop ? 0 : clampV(st.v + (beta * innovation) / dtS);
  return {
    state: { ...base, s: st.s + alpha * innovation, v, varS: (1 - alpha) * st.varS, updates: st.updates + 1, rejections: 0 },
    accepted: true,
    innovation,
    sigma,
  };
}

const clampV = (v: number) => Math.min(MAX_SPEED_MPS, Math.max(0, Number.isFinite(v) ? v : 0));

export function positionSigma(st: FusionState): number {
  return Math.sqrt(st.varS);
}

// ---- #159 dwell ---------------------------------------------------------------------

/**
 * Phone speed < 1 m/s within 30 m of a stop for > 8 s → at stop (v = 0). Leaving either
 * condition clears it.
 */
export function updateDwell(st: FusionState, phone: { speedMps: number | null | undefined; distToStopM: number; t: number }): FusionState {
  const still = phone.speedMps != null && phone.speedMps < DWELL_SPEED_MPS && phone.distToStopM <= DWELL_RADIUS_M;
  if (!still) return st.atStop || st.dwellSince != null ? { ...st, atStop: false, dwellSince: null } : st;
  const since = st.dwellSince ?? phone.t;
  const atStop = phone.t - since > DWELL_MIN_MS;
  return { ...st, dwellSince: since, atStop, v: atStop ? 0 : st.v };
}

// ---- #162 delay trend -----------------------------------------------------------------

export const TREND_INTERVAL_MS = 30_000;
export const TREND_SIZE = 20;
export const TREND_WINDOW_MS = 5 * 60_000;

export interface DelaySample {
  t: number;
  delayMin: number;
}

/** Append at most one sample per 30 s, keeping the last 20. Pure. */
export function pushDelaySample(buf: readonly DelaySample[], sample: DelaySample): DelaySample[] {
  const last = buf[buf.length - 1];
  if (last && sample.t - last.t < TREND_INTERVAL_MS) return buf as DelaySample[];
  return [...buf, sample].slice(-TREND_SIZE);
}

/** Least-squares slope of delay over the last 5 min, in minutes of delay per minute. */
export function delaySlope(buf: readonly DelaySample[], now = buf[buf.length - 1]?.t ?? 0): number | null {
  const pts = buf.filter((p) => now - p.t <= TREND_WINDOW_MS);
  if (pts.length < 2) return null;
  const xs = pts.map((p) => (p.t - pts[0].t) / 60_000);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = pts.reduce((a, p) => a + p.delayMin, 0) / pts.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < pts.length; i++) {
    num += (xs[i] - mx) * (pts[i].delayMin - my);
    den += (xs[i] - mx) ** 2;
  }
  return den === 0 ? null : num / den;
}

/** "Gaining 1 min" / "Losing 2 min" over 5 min, or null when steady (< 0.5 min). */
export function delayTrendLabel(buf: readonly DelaySample[], now?: number): string | null {
  const slope = delaySlope(buf, now);
  if (slope == null) return null;
  const change = slope * (TREND_WINDOW_MS / 60_000);
  const mins = Math.round(Math.abs(change));
  if (mins < 1) return null;
  return change < 0 ? `Gaining ${mins} min` : `Losing ${mins} min`;
}

// ---- #183 offline dead-reckoning ------------------------------------------------------

export interface Segment {
  /** Along-route start/end, metres. */
  fromS: number;
  toS: number;
  /** Scheduled run time, seconds. */
  durationS: number;
}

/** Scheduled speed at `s` from the segment times, or null outside the shape. */
export function segmentSpeed(segments: readonly Segment[], s: number): number | null {
  const seg = segments.find((g) => s >= g.fromS && s < g.toS) ?? null;
  if (!seg || seg.durationS <= 0) return null;
  return (seg.toS - seg.fromS) / seg.durationS;
}

/** Advance `s` by `dtS` seconds through the segments at their scheduled speeds. */
export function advanceBySegments(segments: readonly Segment[], s: number, dtS: number): number {
  let pos = s;
  let left = dtS;
  for (const g of segments) {
    if (left <= 0) break;
    if (pos >= g.toS) continue;
    if (pos < g.fromS) pos = g.fromS;
    const speed = g.durationS > 0 ? (g.toS - g.fromS) / g.durationS : 0;
    if (speed <= 0) continue;
    const need = (g.toS - pos) / speed;
    if (need <= left) {
      pos = g.toS;
      left -= need;
    } else {
      pos += speed * left;
      left = 0;
    }
  }
  return pos;
}

/**
 * No network: keep moving along the shape at scheduled segment speeds, mark the state
 * `offline` with the "Offline estimate" label and widen the uncertainty band.
 */
export function deadReckon(st: FusionState, t: number, segments: readonly Segment[]): FusionState {
  const dt = Math.max(0, (t - st.t) / 1000);
  if (st.atStop) return { ...st, t, offline: true, label: OFFLINE_LABEL, varS: st.varS + (PROCESS_Q * OFFLINE_WIDEN) ** 2 * dt * Math.max(1, dt) };
  const s = advanceBySegments(segments, st.s, dt);
  const v = segmentSpeed(segments, s) ?? st.v;
  return {
    ...st,
    s,
    v,
    t,
    offline: true,
    label: OFFLINE_LABEL,
    varS: st.varS + (PROCESS_Q * OFFLINE_WIDEN) ** 2 * dt * Math.max(1, dt),
  };
}

/** Seconds until `targetS` from the state, with a p10–p90 band (wider offline). */
export function etaTo(st: FusionState, targetS: number, segments: readonly Segment[]): { etaS: number; p10S: number; p90S: number } {
  let etaS = 0;
  let pos = st.s;
  for (const g of segments) {
    if (pos >= targetS) break;
    if (g.toS <= pos) continue;
    const from = Math.max(pos, g.fromS);
    const to = Math.min(targetS, g.toS);
    const speed = g.durationS > 0 ? (g.toS - g.fromS) / g.durationS : 0;
    if (speed > 0 && to > from) etaS += (to - from) / speed;
    pos = to;
  }
  if (pos < targetS) etaS += (targetS - pos) / Math.max(st.v, 5);
  const sd = Math.sqrt(st.varS) / Math.max(st.v, 5) + etaS * (st.offline ? 0.25 : 0.12);
  const z = 1.2816;
  return { etaS, p10S: Math.max(0, etaS - z * sd), p90S: etaS + z * sd };
}

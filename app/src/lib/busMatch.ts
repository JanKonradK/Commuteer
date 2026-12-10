// Bus-match likelihood and posterior (#154), ride prompt gating (#155) and direction
// confirmation (#156). Pure functions: the caller projects the phone and each candidate bus
// onto that trip's shape and passes along-route offsets. Never auto-starts a ride; the island
// asks ("On the A1 to TUS? Tap to ride").
import { load, save } from "./storage";

export const MATCH_SIGMA_M = 60;
/** Along-route disagreement scale between phone and bus projections. */
export const ALONG_SIGMA_M = 120;
/** Fixes kept in the posterior window. */
export const MATCH_WINDOW = 3;
/** Likelihood of "on none of these buses" (≈ a bus 2.5σ away with everything else neutral). */
export const NULL_LIKELIHOOD = Math.exp(-0.5 * 2.5 * 2.5) * 0.5;
/** #155: prompt thresholds. */
export const PROMPT_SPEED_MPS = 12 / 3.6;
export const PROMPT_MIN_PROB = 0.6;

export interface PhoneFix {
  lat: number;
  lon: number;
  accuracyM?: number;
  t: number;
  /** Degrees clockwise from north, when the platform gives one. */
  headingDeg?: number | null;
  speedMps?: number | null;
}

export interface BusCandidate {
  tripId: string;
  lat: number;
  lon: number;
  /** Age of the bus GPS report, seconds. */
  ageS?: number;
  headingDeg?: number | null;
  speedMps?: number | null;
  /** Bus offset along its own shape, metres. */
  busS?: number | null;
  /** Phone projected onto this trip's shape, metres. */
  phoneS?: number | null;
  /** Shape bearing at the phone's projection, degrees. */
  shapeBearingDeg?: number | null;
  /** The same route in the other direction, offered when travel looks reversed (#156). */
  oppositeTripId?: string;
}

export interface MatchResult {
  tripId: string;
  prob: number;
  directionMismatch: boolean;
  oppositeTripId?: string;
}

export interface MatchState {
  /** Per trip: likelihoods of the last fixes (newest last), and phone `s` history for direction. */
  trips: Record<string, { lik: number[]; phoneS: number[] }>;
  nullLik: number[];
  fixes: PhoneFix[];
}

export const emptyMatchState = (): MatchState => ({ trips: {}, nullLik: [], fixes: [] });

export function haversineM(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function bearingDeg(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const rad = Math.PI / 180;
  const y = Math.sin((b.lon - a.lon) * rad) * Math.cos(b.lat * rad);
  const x = Math.cos(a.lat * rad) * Math.sin(b.lat * rad) - Math.sin(a.lat * rad) * Math.cos(b.lat * rad) * Math.cos((b.lon - a.lon) * rad);
  return ((Math.atan2(y, x) / rad) + 360) % 360;
}

export const angleDiff = (a: number, b: number) => {
  const d = Math.abs((((a - b) % 360) + 540) % 360 - 180);
  return d;
};

const gauss = (x: number, sigma: number) => Math.exp(-0.5 * (x / sigma) ** 2);

/** Heading term: 1 aligned, ~0.05 opposite; neutral (1) when either heading is unknown. */
function headingTerm(a?: number | null, b?: number | null): number {
  if (a == null || b == null || !Number.isFinite(a) || !Number.isFinite(b)) return 1;
  return 0.05 + 0.95 * ((1 + Math.cos(angleDiff(a, b) * (Math.PI / 180))) / 2);
}

/** Speed term: Gaussian in the speed difference (σ 4 m/s); neutral when unknown. */
function speedTerm(a?: number | null, b?: number | null): number {
  if (a == null || b == null || !Number.isFinite(a) || !Number.isFinite(b)) return 1;
  return 0.1 + 0.9 * gauss(a - b, 4);
}

/** Phone heading from the fix itself, or from the last two fixes when moving. */
function phoneHeading(fix: PhoneFix, prev?: PhoneFix): number | null {
  if (fix.headingDeg != null && Number.isFinite(fix.headingDeg)) return fix.headingDeg;
  if (prev && haversineM(prev, fix) > 15) return bearingDeg(prev, fix);
  return null;
}

function phoneSpeed(fix: PhoneFix, prev?: PhoneFix): number | null {
  if (fix.speedMps != null && Number.isFinite(fix.speedMps)) return fix.speedMps;
  if (prev && fix.t > prev.t) return haversineM(prev, fix) / ((fix.t - prev.t) / 1000);
  return null;
}

/** The single-fix likelihood of the phone being on `c`. */
export function matchLikelihood(fix: PhoneFix, c: BusCandidate, prev?: PhoneFix): number {
  const sigma = Math.hypot(MATCH_SIGMA_M, fix.accuracyM ?? 0, (c.ageS ?? 0) * (c.speedMps ?? 0) * 0.5);
  const dist = gauss(haversineM(fix, c), sigma);
  const along = c.busS != null && c.phoneS != null ? 0.05 + 0.95 * gauss(c.phoneS - c.busS, ALONG_SIGMA_M) : 1;
  const ph = phoneHeading(fix, prev);
  return dist * along * headingTerm(ph, c.headingDeg) * speedTerm(phoneSpeed(fix, prev), c.speedMps);
}

/** #156: travel is reversed when the phone's projection decreased over the last 2 fixes, or its heading opposes the shape. */
export function directionReversed(phoneS: number[], headingDeg?: number | null, shapeBearingDeg?: number | null): boolean {
  if (phoneS.length >= 2) {
    const d = phoneS[phoneS.length - 1] - phoneS[phoneS.length - 2];
    if (Math.abs(d) > 10) return d < 0;
  }
  if (headingDeg != null && shapeBearingDeg != null) return angleDiff(headingDeg, shapeBearingDeg) > 120;
  return false;
}

const push = (xs: number[], x: number) => [...xs, x].slice(-MATCH_WINDOW);

/**
 * Fold one phone fix into the posterior. Probabilities are over the candidates plus an
 * implicit "on none of them" hypothesis, using the product of the last 3 likelihoods.
 */
export function updateBusMatchPosterior(
  prev: MatchState,
  fix: PhoneFix,
  candidates: readonly BusCandidate[],
): { state: MatchState; results: MatchResult[] } {
  const prevFix = prev.fixes[prev.fixes.length - 1];
  const trips: MatchState["trips"] = {};
  for (const c of candidates) {
    const old = prev.trips[c.tripId] ?? { lik: [], phoneS: [] };
    trips[c.tripId] = {
      lik: push(old.lik, matchLikelihood(fix, c, prevFix)),
      phoneS: c.phoneS != null ? push(old.phoneS, c.phoneS) : old.phoneS,
    };
  }
  const nullLik = push(prev.nullLik, NULL_LIKELIHOOD);
  const state: MatchState = { trips, nullLik, fixes: [...prev.fixes, fix].slice(-MATCH_WINDOW) };

  // Work in log space over the shared window length so a newcomer is not favoured.
  const n = nullLik.length;
  const logScore = (lik: number[]) => {
    const padded = [...Array(Math.max(0, n - lik.length)).fill(NULL_LIKELIHOOD), ...lik].slice(-n);
    return padded.reduce((a, l) => a + Math.log(Math.max(l, 1e-300)), 0);
  };
  const scores = candidates.map((c) => logScore(trips[c.tripId].lik));
  const nullScore = logScore(nullLik);
  const max = Math.max(nullScore, ...scores);
  const exps = scores.map((s) => Math.exp(s - max));
  const z = exps.reduce((a, b) => a + b, Math.exp(nullScore - max));
  const ph = phoneHeading(fix, prevFix);
  const results = candidates
    .map((c, i) => ({
      tripId: c.tripId,
      prob: exps[i] / z,
      directionMismatch: directionReversed(trips[c.tripId].phoneS, ph, c.shapeBearingDeg),
      ...(c.oppositeTripId ? { oppositeTripId: c.oppositeTripId } : {}),
    }))
    .sort((a, b) => b.prob - a.prob);
  return { state, results };
}

// ---- #155 ride prompt --------------------------------------------------------------

const PROMPT_KEY = "ride-prompt-seen";

function seen(): string[] {
  return load<string[]>(PROMPT_KEY, []);
}

/** Remember that the prompt for `tripId` was shown/dismissed (once per trip). */
export function rememberPrompt(tripId: string): void {
  save(PROMPT_KEY, [...seen().filter((t) => t !== tripId), tripId].slice(-50));
}

export function promptAlreadyShown(tripId: string): boolean {
  return seen().includes(tripId);
}

export interface RidePromptOffer {
  tripId: string;
  prob: number;
  /** True when the offer is the opposite-direction trip (#156). */
  reversed: boolean;
}

/**
 * #155: prompt when the phone moved faster than 12 km/h on the last 2 fixes and the top
 * candidate has P > 0.6, once per trip. A reversed direction offers the opposite trip.
 */
export function ridePromptOffer(state: MatchState, results: readonly MatchResult[]): RidePromptOffer | null {
  const top = results[0];
  if (!top || top.prob <= PROMPT_MIN_PROB) return null;
  const f = state.fixes;
  if (f.length < 2) return null;
  const speeds: (number | null)[] = [];
  for (let i = f.length - 2; i < f.length; i++) speeds.push(phoneSpeed(f[i], f[i - 1]));
  if (!speeds.every((s) => s != null && s > PROMPT_SPEED_MPS)) return null;
  const offer =
    top.directionMismatch && top.oppositeTripId
      ? { tripId: top.oppositeTripId, prob: top.prob, reversed: true }
      : { tripId: top.tripId, prob: top.prob, reversed: false };
  return promptAlreadyShown(offer.tripId) ? null : offer;
}

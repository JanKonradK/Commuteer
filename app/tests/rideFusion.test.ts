// #188 web ride tests: fusion, dwell, delay trend, offline, bus match, alerts, wake lock,
// haptics fallback, personal stats, ride store persistence and native rehydration.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wakeLock, vibrate } from "./setup";
import {
  advanceBySegments,
  deadReckon,
  delaySlope,
  delayTrendLabel,
  etaTo,
  initFusion,
  OFFLINE_LABEL,
  pushDelaySample,
  update,
  updateDwell,
  type DelaySample,
  type Segment,
} from "../src/lib/rideFusion";
import {
  emptyMatchState,
  promptAlreadyShown,
  rememberPrompt,
  ridePromptOffer,
  updateBusMatchPosterior,
  type BusCandidate,
  type PhoneFix,
} from "../src/lib/busMatch";
import {
  AlertDeduper,
  alertsOnlyInApp,
  alertStages,
  fireRideAlerts,
  manageRideWakeLock,
  resetRideWakeLockForTests,
  type AlertInput,
} from "../src/lib/rideAlerts";
import { hapticAlert, hapticSelect } from "../src/lib/haptics";
import { fitPersonalWalkSpeedMps, getLegHistory, recordLeg } from "../src/lib/personalStats";
import {
  DEFAULT_ALERT_RULE,
  dismissSummary,
  endRide,
  getRideState,
  rehydrateFromNative,
  resetRideStoreForTests,
  RIDE_KEY,
  setAlertRule,
  startRide,
} from "../src/state/rideStore";
import { pickProfile, rideProfile, resetLocationForTests, subscribeLocation, currentProfile, type GeoBackend } from "../src/lib/location";

beforeEach(() => {
  localStorage.clear();
  resetRideStoreForTests();
  resetRideWakeLockForTests();
  document.documentElement.classList.remove("lowfx");
});

describe("α-β fusion (#158)", () => {
  const bus = (s: number, t: number) => ({ kind: "bus" as const, s, t, ageS: 0 });

  it("converges within 3 updates on a bus at 10 m/s", () => {
    let st = initFusion(0, 0);
    for (const t of [0, 5_000, 10_000]) st = update(st, bus((t / 1000) * 10 + 1000, t)).state;
    expect(Math.abs(st.s - 1100)).toBeLessThan(5);
    expect(Math.abs(st.v - 10)).toBeLessThan(1);
  });

  it("rejects a 400 m outlier with 3σ gating", () => {
    let st = initFusion(0, 0);
    for (let i = 0; i < 6; i++) st = update(st, bus(i * 50, i * 5_000)).state;
    const before = st.s;
    const r = update(st, bus(30 * 10 + 400, 30_000));
    expect(r.accepted).toBe(false);
    expect(Math.abs(r.innovation)).toBeGreaterThan(3 * r.sigma);
    expect(r.state.s).toBeCloseTo(before + r.state.v * 5, 3);
    expect(r.state.rejections).toBe(1);
  });

  it("weights a precise phone fix more than a stale bus report", () => {
    let st = initFusion(0, 0);
    for (let i = 0; i < 4; i++) st = update(st, bus(i * 50, i * 5_000)).state;
    const stale = update(st, { kind: "bus", s: st.s + 10 * 5 + 30, t: 20_000, ageS: 20 }).state;
    const phone = update(st, { kind: "phone", s: st.s + 10 * 5 + 30, t: 20_000, accuracyM: 5 }).state;
    expect(phone.s).toBeGreaterThan(stale.s);
  });

  it("is deterministic", () => {
    const run = () => {
      let st = initFusion(0, 0);
      for (let i = 0; i < 10; i++) st = update(st, { kind: i % 2 ? "phone" : "bus", s: i * 48 + (i % 3) * 7, t: i * 5_000, accuracyM: 12, ageS: 3 }).state;
      return st;
    };
    expect(run()).toEqual(run());
  });
});

describe("dwell (#159)", () => {
  it("holds at stop after > 8 s below 1 m/s within 30 m", () => {
    let st = { ...initFusion(500, 0), v: 8, updates: 3 };
    st = updateDwell(st, { speedMps: 0.3, distToStopM: 12, t: 0 });
    expect(st.atStop).toBe(false);
    st = updateDwell(st, { speedMps: 0.2, distToStopM: 12, t: 8_000 });
    expect(st.atStop).toBe(false);
    st = updateDwell(st, { speedMps: 0.2, distToStopM: 12, t: 8_500 });
    expect(st.atStop).toBe(true);
    expect(st.v).toBe(0);
    st = updateDwell(st, { speedMps: 5, distToStopM: 20, t: 9_000 });
    expect(st.atStop).toBe(false);
  });

  it("does not dwell away from a stop", () => {
    let st = initFusion(0, 0);
    st = updateDwell(st, { speedMps: 0, distToStopM: 80, t: 0 });
    st = updateDwell(st, { speedMps: 0, distToStopM: 80, t: 20_000 });
    expect(st.atStop).toBe(false);
  });
});

describe("delay trend (#162)", () => {
  it("samples at most every 30 s and keeps 20", () => {
    let buf: DelaySample[] = [];
    for (let i = 0; i < 60; i++) buf = pushDelaySample(buf, { t: i * 15_000, delayMin: i });
    expect(buf).toHaveLength(20);
    expect(buf[1].t - buf[0].t).toBe(30_000);
  });

  it("computes slope over the last 5 min", () => {
    let buf: DelaySample[] = [];
    for (let i = 0; i <= 10; i++) buf = pushDelaySample(buf, { t: i * 30_000, delayMin: 4 - i * 0.2 }); // −0.4 min/min
    expect(delaySlope(buf)).toBeCloseTo(-0.4, 5);
    expect(delayTrendLabel(buf)).toBe("Gaining 2 min");
    const losing = buf.map((p, i) => ({ ...p, delayMin: i * 0.1 }));
    expect(delayTrendLabel(losing)).toBe("Losing 1 min");
    const steady = buf.map((p) => ({ ...p, delayMin: 3 }));
    expect(delayTrendLabel(steady)).toBeNull();
  });
});

describe("offline ride (#183)", () => {
  const segs: Segment[] = [
    { fromS: 0, toS: 1000, durationS: 100 },
    { fromS: 1000, toS: 1500, durationS: 100 },
  ];
  it("dead-reckons along segment times with a widened band", () => {
    expect(advanceBySegments(segs, 0, 150)).toBe(1250);
    const online = { ...initFusion(0, 0), varS: 100, updates: 3, v: 10 };
    const off = deadReckon(online, 150_000, segs);
    expect(off.s).toBe(1250);
    expect(off.offline).toBe(true);
    expect(off.label).toBe(OFFLINE_LABEL);
    expect(off.varS).toBeGreaterThan(online.varS);
    const bandOn = etaTo({ ...off, offline: false }, 1500, segs);
    const bandOff = etaTo(off, 1500, segs);
    expect(bandOff.etaS).toBeCloseTo(50, 5);
    expect(bandOff.p90S - bandOff.p10S).toBeGreaterThan(bandOn.p90S - bandOn.p10S);
  });

  it("a fresh measurement clears offline", () => {
    let st = { ...initFusion(0, 0), varS: 100, updates: 3, v: 10 };
    st = deadReckon(st, 10_000, segs);
    st = update(st, { kind: "bus", s: 100, t: 10_000, ageS: 0 }).state;
    expect(st.offline).toBe(false);
    expect(st.label).toBeNull();
  });
});

describe("bus match (#154–#156)", () => {
  // Phone moving north along a road at ~10 m/s; matching bus with it, an opposite-direction bus
  // on the same road a few tens of metres away heading south.
  const lat0 = 53.42;
  const lon0 = -7.94;
  const dLat = (m: number) => m / 111_320;
  const fixes: PhoneFix[] = [0, 1, 2].map((i) => ({ lat: lat0 + dLat(i * 100), lon: lon0, accuracyM: 10, t: i * 10_000, speedMps: 10, headingDeg: 0 }));
  const cands = (i: number): BusCandidate[] => [
    { tripId: "A1-N", lat: lat0 + dLat(i * 100 + 15), lon: lon0, headingDeg: 0, speedMps: 10, busS: i * 100 + 15, phoneS: i * 100, shapeBearingDeg: 0, ageS: 2 },
    { tripId: "A1-S", lat: lat0 + dLat(i * 100 + 40), lon: lon0, headingDeg: 180, speedMps: 10, busS: 3000 - i * 100, phoneS: 3000 - i * 100, shapeBearingDeg: 180, oppositeTripId: "A1-N", ageS: 2 },
  ];

  it("matching bus > 0.8, opposite-direction bus < 0.2", () => {
    let st = emptyMatchState();
    let res = updateBusMatchPosterior(st, fixes[0], cands(0)).results;
    for (let i = 0; i < 3; i++) {
      const out = updateBusMatchPosterior(st, fixes[i], cands(i));
      st = out.state;
      res = out.results;
    }
    expect(res[0].tripId).toBe("A1-N");
    expect(res[0].prob).toBeGreaterThan(0.8);
    expect(res.find((r) => r.tripId === "A1-S")!.prob).toBeLessThan(0.2);
    expect(res.find((r) => r.tripId === "A1-S")!.directionMismatch).toBe(true);
    expect(res[0].directionMismatch).toBe(false);
  });

  it("keeps only the last 3 fixes", () => {
    let st = emptyMatchState();
    for (let i = 0; i < 5; i++) st = updateBusMatchPosterior(st, { ...fixes[0], t: i }, cands(0)).state;
    expect(st.fixes).toHaveLength(3);
    expect(st.trips["A1-N"].lik).toHaveLength(3);
  });

  it("prompts once when fast and confident, never auto-starts", () => {
    let st = emptyMatchState();
    let results = updateBusMatchPosterior(st, fixes[0], cands(0)).results;
    st = updateBusMatchPosterior(st, fixes[0], cands(0)).state;
    expect(ridePromptOffer(st, results)).toBeNull(); // one fix only
    const out = updateBusMatchPosterior(st, fixes[1], cands(1));
    st = out.state;
    results = out.results;
    const offer = ridePromptOffer(st, results);
    expect(offer).toMatchObject({ tripId: "A1-N", reversed: false });
    expect(getRideState().phase).toBe("idle");
    rememberPrompt("A1-N");
    expect(promptAlreadyShown("A1-N")).toBe(true);
    expect(ridePromptOffer(st, results)).toBeNull();
  });

  it("slow phone (< 12 km/h) gets no prompt", () => {
    const slow = fixes.map((f) => ({ ...f, speedMps: 2 }));
    let st = emptyMatchState();
    let results = updateBusMatchPosterior(st, slow[0], cands(0)).results;
    for (let i = 0; i < 2; i++) ({ state: st, results } = updateBusMatchPosterior(st, slow[i], cands(i)));
    expect(ridePromptOffer(st, results)).toBeNull();
  });

  it("offers the opposite-direction trip when travel is reversed (#156)", () => {
    // Phone heading south on the A1-N shape (s decreasing); A1-N's opposite is A1-S.
    const rev: PhoneFix[] = [0, 1].map((i) => ({ lat: lat0 - dLat(i * 100), lon: lon0, accuracyM: 10, t: i * 10_000, speedMps: 10, headingDeg: 180 }));
    const c = (i: number): BusCandidate[] => [
      { tripId: "A1-N", lat: lat0 - dLat(i * 100 + 10), lon: lon0, headingDeg: 180, speedMps: 10, phoneS: 1000 - i * 100, busS: 990 - i * 100, shapeBearingDeg: 0, oppositeTripId: "A1-S" },
    ];
    let st = emptyMatchState();
    let results = updateBusMatchPosterior(st, rev[0], c(0)).results;
    for (let i = 0; i < 2; i++) ({ state: st, results } = updateBusMatchPosterior(st, rev[i], c(i)));
    expect(results[0].directionMismatch).toBe(true);
    expect(ridePromptOffer(st, results)).toMatchObject({ tripId: "A1-S", reversed: true });
  });
});

describe("ride alerts (#167, #169)", () => {
  const base: AlertInput = {
    tripId: "T1",
    alightSeq: 12,
    alightName: "TUS",
    stopsAway: 3,
    distToAlightM: 2000,
    rule: { ...DEFAULT_ALERT_RULE, stopsBefore: 2 },
  };

  it("fires each stage once per (trip, seq, stage)", () => {
    const d = new AlertDeduper();
    expect(d.take(alertStages(base))).toEqual([]);
    expect(d.take(alertStages({ ...base, stopsAway: 2 })).map((a) => a.key)).toEqual(["T1:12:get_ready"]);
    expect(d.take(alertStages({ ...base, stopsAway: 1 }))).toEqual([]);
    expect(d.take(alertStages({ ...base, stopsAway: 0, distToAlightM: 600 })).map((a) => a.stage)).toEqual(["next_stop"]);
    expect(d.take(alertStages({ ...base, stopsAway: 0, distToAlightM: 120 })).map((a) => a.stage)).toEqual(["now"]);
    expect(d.take(alertStages({ ...base, stopsAway: 0, distToAlightM: 50 }))).toEqual([]);
  });

  it("at_alight rule skips get_ready", () => {
    expect(alertStages({ ...base, stopsAway: 1, rule: { ...base.rule, kind: "at_alight" } })).toEqual([]);
  });

  it("connection at risk fires once when catch drops 0.8 → 0.4, with Plan B", () => {
    const d = new AlertDeduper();
    const onward = { label: "466", catchChance: 0.8, fallback: "next 466 at 18:20" };
    expect(d.take(alertStages({ ...base, onward }))).toEqual([]);
    const fired = d.take(alertStages({ ...base, onward: { ...onward, catchChance: 0.4 } }));
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ stage: "connection_at_risk", title: "466 connection at risk", body: "Plan B: next 466 at 18:20" });
    expect(d.take(alertStages({ ...base, onward: { ...onward, catchChance: 0.3 } }))).toEqual([]);
  });

  it("foreground firing buzzes per the rule; background leaves it to the FGS", async () => {
    const d = new AlertDeduper();
    const seen: string[] = [];
    await fireRideAlerts(d, { ...base, stopsAway: 1 }, { foreground: true, onAlert: (a) => seen.push(a.stage) });
    expect(seen).toEqual(["get_ready"]);
    expect(vibrate.calls()).toHaveLength(1);
    await fireRideAlerts(d, { ...base, stopsAway: 0, distToAlightM: 400 }, { foreground: false });
    expect(vibrate.calls()).toHaveLength(1);
  });

  it("banner when notifications are denied or the FGS did not start", () => {
    expect(alertsOnlyInApp({ notificationsGranted: true, fgsStarted: true })).toBe(false);
    expect(alertsOnlyInApp({ notificationsGranted: false, fgsStarted: true })).toBe(true);
    expect(alertsOnlyInApp({ notificationsGranted: true, fgsStarted: false })).toBe(true);
  });
});

describe("screen wake lock (#171)", () => {
  it("holds only in the foreground within 2 stops, releases on background and after alight", async () => {
    expect(await manageRideWakeLock(4, true)).toBe(false);
    expect(wakeLock.requested()).toBe(0);
    expect(await manageRideWakeLock(2, true)).toBe(true);
    expect(await manageRideWakeLock(1, true)).toBe(true);
    expect(wakeLock.requested()).toBe(1);
    expect(await manageRideWakeLock(1, false)).toBe(false);
    expect(wakeLock.active()).toBe(0);
    expect(await manageRideWakeLock(0, true)).toBe(true);
    expect(wakeLock.active()).toBe(1);
    expect(await manageRideWakeLock(0, true, true)).toBe(false);
    expect(wakeLock.active()).toBe(0);
  });
});

describe("haptics (#170)", () => {
  it("falls back to navigator.vibrate on the web", async () => {
    expect(await hapticAlert("warning")).toBe(true);
    expect(await hapticSelect()).toBe(true);
    expect(vibrate.calls()).toEqual([[120, 80, 120], 10]);
  });

  it("selection ticks are off in lowfx; alerts still fire", async () => {
    document.documentElement.classList.add("lowfx");
    expect(await hapticSelect()).toBe(false);
    expect(await hapticAlert("success")).toBe(true);
    expect(vibrate.calls()).toEqual([[40, 60, 40]]);
  });

  it("uses the native plugin when present", async () => {
    const notification = vi.fn(async () => undefined);
    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true, Plugins: { Haptics: { notification } } };
    try {
      expect(await hapticAlert("success")).toBe(true);
      expect(notification).toHaveBeenCalledWith({ type: "SUCCESS" });
      expect(vibrate.calls()).toEqual([]);
    } finally {
      delete (globalThis as { Capacitor?: unknown }).Capacitor;
    }
  });
});

describe("personal stats (#181)", () => {
  it("needs ≥ 3 walks; median clamped to [0.8, 2.0]", () => {
    recordLeg({ kind: "walk", distanceM: 600, durationS: 500, at: 1 });
    recordLeg({ kind: "ride", distanceM: 9000, durationS: 900, at: 2 });
    recordLeg({ kind: "walk", distanceM: 700, durationS: 500, at: 3 });
    expect(fitPersonalWalkSpeedMps()).toBeNull();
    recordLeg({ kind: "walk", distanceM: 650, durationS: 500, at: 4 });
    expect(fitPersonalWalkSpeedMps()).toBeCloseTo(1.3, 5);
    expect(getLegHistory()).toHaveLength(4);
    const slow = [1, 2, 3].map((i) => ({ kind: "walk" as const, distanceM: 300, durationS: 500, at: i }));
    expect(fitPersonalWalkSpeedMps(slow)).toBe(0.8);
    const fast = [1, 2, 3].map((i) => ({ kind: "walk" as const, distanceM: 1250, durationS: 500, at: i }));
    expect(fitPersonalWalkSpeedMps(fast)).toBe(2.0);
  });

  it("ignores implausible samples and bad input", () => {
    expect(recordLeg({ kind: "walk", distanceM: 0, durationS: 10, at: 0 })).toBe(false);
    const junk = [1, 2, 3].map((i) => ({ kind: "walk" as const, distanceM: 5000, durationS: 100, at: i }));
    expect(fitPersonalWalkSpeedMps(junk)).toBeNull();
  });
});

describe("ride store (#151, #152, #168, #180)", () => {
  const T0 = Date.UTC(2026, 11, 10, 8, 0);
  const input = { tripId: "T1", serviceDate: "20261210", route: "A1", dest: "TUS", alightSeq: 12, tripEndMs: T0 + 20 * 60_000, boardS: 0, alightS: 6000 };

  afterEach(() => vi.useRealTimers());

  it("persists under ride-session and restores within trip end + 15 min", () => {
    vi.useFakeTimers({ now: T0 + 60_000 });
    startRide(input, T0);
    setAlertRule({ kind: "stops_before", stopsBefore: 3, sound: true });
    expect(JSON.parse(localStorage.getItem(RIDE_KEY)!)).toMatchObject({ tripId: "T1", phase: "riding" });
    resetRideStoreForTests();
    expect(getRideState()).toMatchObject({ tripId: "T1", phase: "riding", alertRule: { stopsBefore: 3, sound: true } });
  });

  it("drops an expired session", () => {
    startRide(input, T0);
    resetRideStoreForTests();
    vi.useFakeTimers({ now: input.tripEndMs + 16 * 60_000 });
    expect(getRideState().phase).toBe("idle");
    expect(localStorage.getItem(RIDE_KEY)).toBeNull();
  });

  it("endRide gives planned vs actual and average speed; dismiss clears", () => {
    vi.useFakeTimers({ now: T0 });
    startRide(input, T0);
    const s = endRide(T0 + 25 * 60_000)!;
    expect(s).toMatchObject({ diffMin: 5, durationMin: 25, distanceM: 6000, avgSpeedKmh: 14.4 });
    expect(getRideState().phase).toBe("ended");
    dismissSummary();
    expect(getRideState().phase).toBe("idle");
    expect(localStorage.getItem(RIDE_KEY)).toBeNull();
  });

  it("rehydrates from LiveJourney.getState() when the service is running", async () => {
    vi.useFakeTimers({ now: T0 });
    const getState = vi.fn(async () => ({ running: true, ride: { ...input, tripId: "T9", startedAt: T0 - 60_000 } }));
    const st = await rehydrateFromNative(getState);
    expect(st).toMatchObject({ tripId: "T9", phase: "riding", startedAt: T0 - 60_000 });
    resetRideStoreForTests();
    expect(getRideState().tripId).toBe("T9");
  });

  it("keeps local state when the service is not running or getState throws", async () => {
    vi.useFakeTimers({ now: T0 });
    startRide(input, T0);
    await rehydrateFromNative(async () => ({ running: false }));
    expect(getRideState().tripId).toBe("T1");
    await rehydrateFromNative(async () => {
      throw new Error("no plugin");
    });
    expect(getRideState().tripId).toBe("T1");
  });
});

describe("shared location (#153)", () => {
  afterEach(() => resetLocationForTests());

  it("one watch, highest-priority profile wins, ref-counted", async () => {
    const watches: { id: number; opts: { enableHighAccuracy: boolean; interval?: number } }[] = [];
    const cleared: number[] = [];
    let n = 0;
    const backend: GeoBackend = {
      watch: (opts) => {
        const id = ++n;
        watches.push({ id, opts });
        return id;
      },
      clear: (id) => void cleared.push(Number(id)),
      once: async () => ({ latitude: 0, longitude: 0, accuracy: 5, timestamp: Date.now() }),
    };
    await resetLocationForTests(backend);
    expect(pickProfile(["idle", "riding", "following"])).toBe("riding");
    expect(rideProfile(2)).toBe("riding-near");
    expect(rideProfile(3)).toBe("riding");
    const a = subscribeLocation("following", () => undefined);
    const b = subscribeLocation("riding", () => undefined);
    await Promise.resolve();
    await Promise.resolve();
    expect(currentProfile()).toBe("riding");
    b.setProfile("riding-near");
    await new Promise((r) => setTimeout(r, 0));
    expect(currentProfile()).toBe("riding-near");
    expect(watches.at(-1)!.opts).toMatchObject({ enableHighAccuracy: true, interval: 5_000 });
    b.stop();
    await new Promise((r) => setTimeout(r, 0));
    expect(currentProfile()).toBe("following");
    a.stop();
    await new Promise((r) => setTimeout(r, 0));
    expect(currentProfile()).toBeNull();
    // Every watch started was cleared: at most one active at a time.
    expect(cleared.sort()).toEqual(watches.map((w) => w.id).sort());
  });
});

// #252 Measured low-power mode (frame-time probe, 60 s fallback, persistence)
// and #304 Reduced-data mode (`isSaveData`, `dataPolicy`, `radarIntervalMs`).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyPerfMode,
  createFrameProbe,
  currentTier,
  dataPolicy,
  getLowFxSetting,
  getStoredTier,
  initPerfMode,
  isLowFx,
  isOnWifi,
  isSaveData,
  lowFxReasons,
  needsProbe,
  p90,
  P90_LIMIT_MS,
  PROBE_FALLBACK_MS,
  PROBE_SAMPLE_MS,
  radarIntervalMs,
  SAVE_DATA_RADAR_MS,
  setLowFxSetting,
  tierFor,
  type ProbeResult,
} from "../src/lib/perfMode";
import { media } from "./setup";

function setConnection(conn: { saveData?: boolean; type?: string } | undefined): void {
  Object.defineProperty(navigator, "connection", {
    configurable: true,
    writable: true,
    value: conn,
  });
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.classList.remove("lowfx");
  setConnection(undefined);
  media.set({ reducedMotion: false, reducedTransparency: false });
});

afterEach(() => {
  vi.useRealTimers();
  setConnection(undefined);
  document.documentElement.classList.remove("lowfx");
});

describe("p90 & tierFor (#252)", () => {
  it("computes nearest-rank 90th percentile", () => {
    expect(Number.isNaN(p90([]))).toBe(true);
    expect(p90([16, 16, 16, 16, 16, 16, 16, 16, 24, 30])).toBe(24);
    expect(p90([16, 16, 16, 16, 16, 16, 16, 16, 25, 30])).toBe(25);
  });

  it("classifies p90 > 24 ms as lowfx and <= 24 ms as full", () => {
    expect(tierFor([16, 16, 24])).toBe("full");
    expect(tierFor([16, 16, 24.1])).toBe("lowfx");
    expect(P90_LIMIT_MS).toBe(24);
  });
});

describe("frame-time probe (#252)", () => {
  it("switches to lowfx and persists when p90 > 24 ms over a 3 s non-pan window", () => {
    vi.useFakeTimers();
    let result: ProbeResult | null = null;
    const probe = createFrameProbe({
      version: "0.6.0",
      frames: null,
      onResult: (r) => {
        result = r;
      },
    });

    probe.openWindow();
    // Feed 100 frames at 32 ms = 3200 ms >= PROBE_SAMPLE_MS (3000 ms)
    for (let i = 0; i < 100; i++) probe.feed(32);

    expect(probe.status).toBe("done");
    expect(result).toMatchObject({ status: "done", tier: "lowfx" });
    expect(result!.p90).toBeGreaterThan(P90_LIMIT_MS);
    expect(isLowFx()).toBe(true);
    expect(currentTier("0.6.0")).toBe("lowfx");
    expect(getStoredTier()?.version).toBe("0.6.0");
    expect(lowFxReasons("0.6.0")).toContain("probe");
  });

  it("keeps glass on when frames are smooth (p90 <= 24 ms)", () => {
    vi.useFakeTimers();
    let result: ProbeResult | null = null;
    const probe = createFrameProbe({
      version: "0.6.0",
      frames: null,
      onResult: (r) => {
        result = r;
      },
    });

    probe.openWindow();
    // 200 frames at 16 ms = 3200 ms >= 3000 ms
    for (let i = 0; i < 200; i++) probe.feed(16);

    expect(probe.status).toBe("done");
    expect(result).toMatchObject({ status: "done", tier: "full", p90: 16 });
    expect(isLowFx()).toBe(false);
    expect(currentTier("0.6.0")).toBe("full");
    expect(needsProbe("0.6.0")).toBe(false);
  });

  it("ignores frames while closed, panning, or stalled (> 250 ms)", () => {
    vi.useFakeTimers();
    let result: ProbeResult | null = null;
    const probe = createFrameProbe({
      version: "0.6.0",
      frames: null,
      onResult: (r) => {
        result = r;
      },
    });

    // Window closed -> ignored
    for (let i = 0; i < 200; i++) probe.feed(40);
    expect(probe.status).toBe("idle");

    // Panning -> ignored (#251 already disables glass during pan)
    probe.openWindow();
    probe.setPanning(true);
    for (let i = 0; i < 200; i++) probe.feed(40);
    expect(probe.status).toBe("idle");

    // Stop panning, feed stalled deltas (> 250 ms) -> ignored
    probe.setPanning(false);
    for (let i = 0; i < 50; i++) probe.feed(500);
    expect(probe.status).toBe("idle");
    expect(result).toBeNull();

    // Now feed valid 16 ms frames until PROBE_SAMPLE_MS is reached
    const count = Math.ceil(PROBE_SAMPLE_MS / 16);
    for (let i = 0; i < count; i++) probe.feed(16);
    expect(probe.status).toBe("done");
    expect((result as ProbeResult | null)?.tier).toBe("full");
  });

  it("defers after 60 s fallback without persisting, keeping glass on for next launch", () => {
    vi.useFakeTimers();
    let result: ProbeResult | null = null;
    const probe = createFrameProbe({
      version: "0.6.0",
      frames: null,
      onResult: (r) => {
        result = r;
      },
    });

    probe.openWindow();
    // Only 500 ms sampled (not enough for 3000 ms)
    for (let i = 0; i < 20; i++) probe.feed(25);
    expect(probe.status).toBe("sampling");

    vi.advanceTimersByTime(PROBE_FALLBACK_MS);

    expect(probe.status).toBe("deferred");
    expect(result).toEqual({ status: "deferred", tier: null, p90: null, samples: 20 });
    expect(getStoredTier()).toBeNull();
    expect(needsProbe("0.6.0")).toBe(true);
    expect(isLowFx()).toBe(false);
  });

  it("invalidates persisted tier and re-probes after an app update", () => {
    vi.useFakeTimers();
    const probe = createFrameProbe({ version: "0.6.0", frames: null });
    probe.openWindow();
    for (let i = 0; i < 120; i++) probe.feed(30);

    expect(currentTier("0.6.0")).toBe("lowfx");
    expect(needsProbe("0.6.0")).toBe(false);
    // New app version triggers re-probe
    expect(currentTier("0.6.1")).toBeNull();
    expect(needsProbe("0.6.1")).toBe(true);
  });
});

describe("lowfx signals & initPerfMode (#252)", () => {
  it("responds to Settings toggle and prefers-reduced-transparency", () => {
    expect(getLowFxSetting()).toBe(false);
    expect(applyPerfMode("0.6.0")).toBe(false);

    setLowFxSetting(true);
    expect(getLowFxSetting()).toBe(true);
    expect(isLowFx()).toBe(true);
    expect(lowFxReasons("0.6.0")).toContain("setting");

    setLowFxSetting(false);
    expect(isLowFx()).toBe(false);

    const { dispose } = initPerfMode("0.6.0");
    media.setReducedTransparency(true);
    expect(isLowFx()).toBe(true);
    expect(lowFxReasons("0.6.0")).toContain("reduced-transparency");

    media.setReducedTransparency(false);
    expect(isLowFx()).toBe(false);
    dispose();
  });
});

describe("reduced-data mode (#304)", () => {
  it("uses normal cadence and retina tiles when Save-Data is off", () => {
    setConnection({ saveData: false, type: "cellular" });
    expect(isSaveData()).toBe(false);
    expect(isOnWifi()).toBe(false);
    expect(radarIntervalMs(20_000)).toBe(20_000);
    expect(dataPolicy()).toEqual({
      radarMinIntervalMs: null,
      retinaTiles: true,
      bundleDownloads: true,
    });
  });

  it("caps radar to 60 s, disables @2x tiles, enables lowfx, and defers bundles off Wi-Fi", () => {
    setConnection({ saveData: true, type: "cellular" });
    applyPerfMode("0.6.0");

    expect(isSaveData()).toBe(true);
    expect(isOnWifi()).toBe(false);
    expect(isLowFx()).toBe(true);
    expect(lowFxReasons("0.6.0")).toContain("save-data");
    expect(radarIntervalMs(20_000)).toBe(SAVE_DATA_RADAR_MS);
    expect(radarIntervalMs(90_000)).toBe(90_000);
    expect(dataPolicy()).toEqual({
      radarMinIntervalMs: SAVE_DATA_RADAR_MS,
      retinaTiles: false,
      bundleDownloads: false,
    });
  });

  it("allows bundle downloads on Wi-Fi even with Save-Data enabled", () => {
    setConnection({ saveData: true, type: "wifi" });
    expect(isSaveData()).toBe(true);
    expect(isOnWifi()).toBe(true);
    expect(dataPolicy().bundleDownloads).toBe(true);
    expect(dataPolicy().retinaTiles).toBe(false);
    expect(dataPolicy().radarMinIntervalMs).toBe(SAVE_DATA_RADAR_MS);
  });
});

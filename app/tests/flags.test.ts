import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  FLAG_NAMES,
  getAllFlags,
  getFlag,
  resetFlags,
  setFlag,
  subscribeFlags,
  useFlag,
} from "../src/lib/flags";

describe("flags", () => {
  beforeEach(() => {
    localStorage.clear();
    resetFlags();
  });

  it("exposes expected flag names and graduated defaults", () => {
    expect(FLAG_NAMES).toEqual([
      "raptor",
      "island",
      "rideFgsLocation",
      "liveUpdates",
      "dataBundle",
    ]);
    expect(getAllFlags()).toEqual({
      raptor: true,
      island: true,
      rideFgsLocation: true,
      liveUpdates: true,
      dataBundle: true,
    });
  });

  it("persists overrides (both off and on) and notifies subscribers", () => {
    const fn = vi.fn();
    const off = subscribeFlags(fn);
    setFlag("island", false);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(getFlag("island")).toBe(false);
    expect(JSON.parse(localStorage.getItem("flags")!)).toEqual({ island: false });
    setFlag("island", true);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(JSON.parse(localStorage.getItem("flags")!)).toEqual({});
    off();
    setFlag("dataBundle", true);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("re-renders useFlag on change", () => {
    const { result } = renderHook(() => useFlag("island"));
    expect(result.current).toBe(true);
    act(() => setFlag("island", false));
    expect(result.current).toBe(false);
    act(() => resetFlags());
    expect(result.current).toBe(true);
  });

  it("ignores junk in storage", async () => {
    localStorage.setItem("flags", JSON.stringify({ island: "yes", dataBundle: true, bogus: true }));
    vi.resetModules();
    const fresh = await import("../src/lib/flags");
    expect(fresh.getAllFlags()).toMatchObject({ island: true, dataBundle: true });
    expect("bogus" in fresh.getAllFlags()).toBe(false);
  });

  it("runs the legacy path when a flag is switched off", () => {
    const pick = () => (getFlag("raptor") ? "new" : "legacy");
    expect(pick()).toBe("new");
    setFlag("raptor", false);
    expect(pick()).toBe("legacy");
  });
});

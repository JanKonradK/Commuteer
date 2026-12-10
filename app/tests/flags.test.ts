import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  FLAG_NAMES, getAllFlags, getFlag, resetFlags, setFlag, subscribeFlags, useFlag,
} from "../src/lib/flags";

describe("flags", () => {
  beforeEach(() => {
    localStorage.clear();
    resetFlags();
  });

  it("defaults every flag to off", () => {
    expect(FLAG_NAMES).toEqual(["raptor", "glass", "island", "rideFgsLocation", "liveUpdates", "cartoTiles", "dataBundle"]);
    for (const n of FLAG_NAMES) expect(getFlag(n)).toBe(false);
    expect(Object.values(getAllFlags()).every((v) => v === false)).toBe(true);
  });

  it("persists a toggle and notifies subscribers", () => {
    const fn = vi.fn();
    const off = subscribeFlags(fn);
    setFlag("glass", true);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(getFlag("glass")).toBe(true);
    expect(JSON.parse(localStorage.getItem("flags")!)).toEqual({ glass: true });
    setFlag("glass", false);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(JSON.parse(localStorage.getItem("flags")!)).toEqual({});
    off();
    setFlag("raptor", true);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("re-renders useFlag on change", () => {
    const { result } = renderHook(() => useFlag("island"));
    expect(result.current).toBe(false);
    act(() => setFlag("island", true));
    expect(result.current).toBe(true);
    act(() => resetFlags());
    expect(result.current).toBe(false);
  });

  it("ignores junk in storage", async () => {
    localStorage.setItem("flags", JSON.stringify({ glass: "yes", raptor: true, bogus: true }));
    vi.resetModules();
    const fresh = await import("../src/lib/flags");
    expect(fresh.getAllFlags()).toMatchObject({ glass: false, raptor: true });
    expect("bogus" in fresh.getAllFlags()).toBe(false);
  });

  it("runs the legacy path when a flag is off", () => {
    const pick = () => (getFlag("raptor") ? "new" : "legacy");
    expect(pick()).toBe("legacy");
    setFlag("raptor", true);
    expect(pick()).toBe("new");
  });
});

import L from "leaflet";
import { afterEach, describe, expect, it, vi } from "vitest";
import { glide, glideAt, hold, moving, release, stopMove } from "../src/map/glide";

const map = () => {
  const el = document.createElement("div");
  Object.defineProperty(el, "clientWidth", { value: 400 });
  Object.defineProperty(el, "clientHeight", { value: 800 });
  document.body.append(el);
  return L.map(el, { center: [53.42, -7.94], zoom: 11, zoomSnap: 0.25 });
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("map glide", () => {
  afterEach(() => { document.body.innerHTML = ""; });

  it("starts at rest and lands exactly", () => {
    expect(glideAt(0)).toBe(0);
    expect(glideAt(16)).toBeLessThan(0.06);
    expect(glideAt(600)).toBe(1);
  });

  it("ends on the asked view with one zoomend and moveend", async () => {
    const m = map(), end = vi.fn(), zoomEnd = vi.fn();
    m.on("moveend", end).on("zoomend", zoomEnd);
    glide(m, () => ({ center: L.latLng(53.45, -7.9), zoom: 10 }), L.latLng(53.45, -7.9), true);
    await wait(60);
    expect(m.getZoom()).toBeLessThan(11);
    expect(m.getZoom()).toBeGreaterThan(10);
    await wait(650);
    expect(m.getZoom()).toBe(10);
    expect(m.getCenter().lat).toBeCloseTo(53.45, 3);
    expect(end).toHaveBeenCalledTimes(1);
    expect(zoomEnd).toHaveBeenCalledTimes(1);
    m.remove();
  });

  it("stops where it is when something takes over", async () => {
    const m = map(), end = vi.fn();
    m.on("moveend", end);
    glide(m, () => ({ center: L.latLng(53.45, -7.9), zoom: 10 }), L.latLng(53.45, -7.9), true);
    await wait(60);
    stopMove(m);
    const z = m.getZoom();
    await wait(80);
    expect(m.getZoom()).toBe(z);
    expect(end).toHaveBeenCalledTimes(1);
    m.remove();
  });

  it("is held by the panel until it lets go", () => {
    const m = map(), end = vi.fn(), start = vi.fn();
    m.on("moveend", end).on("zoomstart", start);
    for (const zoom of [10.9, 10.7, 10.4]) hold(m, { center: L.latLng(53.43, -7.93), zoom });
    expect([moving(m), m.getZoom()]).toEqual(["hold", 10.4]);
    expect([start.mock.calls.length, end.mock.calls.length]).toEqual([1, 0]);
    release(m);
    release(m);
    expect([moving(m), end.mock.calls.length]).toEqual([undefined, 1]);
    m.remove();
  });
});

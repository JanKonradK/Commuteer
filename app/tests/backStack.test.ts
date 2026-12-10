// #075: Android back closes the innermost overlay, then goes to Map, then exits.
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  backLayers,
  backReducer,
  decideBack,
  handleBack,
  installBackButton,
  pushLayer,
  resetBackStack,
  useBackLayer,
} from "../src/lib/backStack";

afterEach(() => {
  resetBackStack();
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
});

const opts = () => ({ onMapTab: true, goMap: vi.fn(), exit: vi.fn() });

describe("backStack", () => {
  it("reducer keeps opening order and re-pushes to the top", () => {
    const a = { id: 1, close: () => {} };
    const b = { id: 2, close: () => {} };
    let s = backReducer([], { type: "push", layer: a });
    s = backReducer(s, { type: "push", layer: b });
    s = backReducer(s, { type: "push", layer: a });
    expect(s.map((l) => l.id)).toEqual([2, 1]);
    expect(backReducer(s, { type: "remove", id: 1 }).map((l) => l.id)).toEqual([2]);
  });

  it("decideBack: layer, else tab, else exit", () => {
    expect(decideBack([{ id: 1, close: () => {} }], true)).toBe("layer");
    expect(decideBack([], false)).toBe("tab");
    expect(decideBack([], true)).toBe("exit");
  });

  it("closes layers innermost first, then the tab, then exits", () => {
    const order: string[] = [];
    pushLayer(() => order.push("search"));
    pushLayer(() => order.push("sheet"));
    const o = opts();
    expect(handleBack(o)).toBe("layer");
    expect(handleBack(o)).toBe("layer");
    expect(order).toEqual(["sheet", "search"]);
    expect(handleBack({ ...o, onMapTab: false })).toBe("tab");
    expect(o.goMap).toHaveBeenCalledOnce();
    expect(handleBack(o)).toBe("exit");
    expect(o.exit).toHaveBeenCalledOnce();
  });

  it("useBackLayer registers only while open and calls the latest close", () => {
    const first = vi.fn();
    const latest = vi.fn();
    const { rerender, unmount } = renderHook(({ open, close }) => useBackLayer(open, close), {
      initialProps: { open: false, close: first },
    });
    expect(backLayers()).toHaveLength(0);
    rerender({ open: true, close: first });
    rerender({ open: true, close: latest });
    expect(backLayers()).toHaveLength(1);
    act(() => void handleBack(opts()));
    expect(latest).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
    rerender({ open: false, close: latest });
    rerender({ open: true, close: latest });
    unmount();
    expect(backLayers()).toHaveLength(0);
  });

  it("installBackButton wires the Capacitor App plugin and is a no-op on the web", async () => {
    expect(installBackButton(() => {})).toBeTypeOf("function");
    let cb: (() => void) | undefined;
    const remove = vi.fn();
    const App = {
      addListener: vi.fn((_e: string, f: () => void) => {
        cb = f;
        return Promise.resolve({ remove });
      }),
      exitApp: vi.fn(),
    };
    (globalThis as { Capacitor?: unknown }).Capacitor = { Plugins: { App } };
    const onBack = vi.fn((exit: () => void) => exit());
    const off = installBackButton(onBack);
    expect(App.addListener).toHaveBeenCalledWith("backButton", expect.any(Function));
    cb!();
    expect(onBack).toHaveBeenCalledOnce();
    expect(App.exitApp).toHaveBeenCalledOnce();
    await Promise.resolve();
    off();
    expect(remove).toHaveBeenCalledOnce();
  });
});

// Vitest setup: jest-dom matchers, RTL cleanup, and controllable mocks for the
// browser APIs the app relies on but happy-dom lacks or can't drive.
//
// Tests import the controls below to flip media preferences or inspect calls:
//   import { media, wakeLock, vibrate } from "./setup";
//   media.set({ reducedMotion: true });

import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";

// ---- matchMedia ---------------------------------------------------------------

export interface MediaState {
  reducedMotion: boolean;
  reducedTransparency: boolean;
  dark: boolean;
}

type Listener = (e: MediaQueryListEvent) => void;

interface MockMql {
  query: string;
  listeners: Set<Listener>;
  onchange: ((this: MediaQueryList, e: MediaQueryListEvent) => unknown) | null;
  last: boolean;
}

// State lives on globalThis so it is shared even if a test imports this module separately.
interface SetupState {
  media: MediaState;
  mqls: MockMql[];
  vibrations: (number | number[])[];
  wakeLocks: { type: string; released: boolean }[];
}
const g = globalThis as typeof globalThis & { __commuteerSetup?: SetupState };
const state = (): SetupState =>
  (g.__commuteerSetup ??= { media: defaults(), mqls: [], vibrations: [], wakeLocks: [] });

function defaults(): MediaState {
  return { reducedMotion: false, reducedTransparency: false, dark: false };
}

function evaluate(query: string, m: MediaState): boolean {
  const q = query.toLowerCase().replace(/\s+/g, "");
  if (q.includes("prefers-reduced-motion:reduce")) return m.reducedMotion;
  if (q.includes("prefers-reduced-motion:no-preference")) return !m.reducedMotion;
  if (q.includes("prefers-reduced-transparency:reduce")) return m.reducedTransparency;
  if (q.includes("prefers-reduced-transparency:no-preference")) return !m.reducedTransparency;
  if (q.includes("prefers-color-scheme:dark")) return m.dark;
  if (q.includes("prefers-color-scheme:light")) return !m.dark;
  return false;
}

function matchMedia(query: string): MediaQueryList {
  const mql: MockMql = { query, listeners: new Set(), onchange: null, last: evaluate(query, state().media) };
  state().mqls.push(mql);
  const list = {
    get matches() {
      return evaluate(query, state().media);
    },
    media: query,
    get onchange() {
      return mql.onchange;
    },
    set onchange(fn) {
      mql.onchange = fn;
    },
    addListener: (fn: Listener | null) => fn && mql.listeners.add(fn),
    removeListener: (fn: Listener | null) => fn && mql.listeners.delete(fn),
    addEventListener: (_type: string, fn: Listener) => mql.listeners.add(fn),
    removeEventListener: (_type: string, fn: Listener) => mql.listeners.delete(fn),
    dispatchEvent: () => true,
  };
  return list as unknown as MediaQueryList;
}

/** Media preference controls. `set` fires `change` on every query whose result flips. */
export const media = {
  get: (): MediaState => ({ ...state().media }),
  set(patch: Partial<MediaState>): void {
    state().media = { ...state().media, ...patch };
    for (const mql of state().mqls) {
      const now = evaluate(mql.query, state().media);
      if (now === mql.last) continue;
      mql.last = now;
      const event = { matches: now, media: mql.query } as MediaQueryListEvent;
      for (const fn of [...mql.listeners]) fn(event);
      mql.onchange?.call({ matches: now, media: mql.query } as MediaQueryList, event);
    }
  },
  setReducedMotion: (on: boolean) => media.set({ reducedMotion: on }),
  setReducedTransparency: (on: boolean) => media.set({ reducedTransparency: on }),
  /** Number of live listeners across all queries (to check components unsubscribe). */
  listenerCount: () => state().mqls.reduce((n, m) => n + m.listeners.size + (m.onchange ? 1 : 0), 0),
};

// ---- Observers ----------------------------------------------------------------

class MockResizeObserver implements ResizeObserver {
  static instances: MockResizeObserver[] = [];
  readonly targets = new Set<Element>();
  constructor(readonly callback: ResizeObserverCallback) {
    MockResizeObserver.instances.push(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
  }
}

class MockIntersectionObserver implements IntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  readonly root = null;
  readonly rootMargin = "0px";
  readonly thresholds = [0];
  readonly targets = new Set<Element>();
  constructor(readonly callback: IntersectionObserverCallback) {
    MockIntersectionObserver.instances.push(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
  }
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

/** Fire observer callbacks for every observed element. */
export const observers = {
  resize(width = 390, height = 844): void {
    for (const o of MockResizeObserver.instances) {
      const entries = [...o.targets].map(
        (target) => ({ target, contentRect: { width, height, top: 0, left: 0 } }) as unknown as ResizeObserverEntry,
      );
      if (entries.length) o.callback(entries, o);
    }
  },
  intersect(isIntersecting = true): void {
    for (const o of MockIntersectionObserver.instances) {
      const entries = [...o.targets].map(
        (target) =>
          ({ target, isIntersecting, intersectionRatio: isIntersecting ? 1 : 0 }) as unknown as IntersectionObserverEntry,
      );
      if (entries.length) o.callback(entries, o);
    }
  },
};

// ---- navigator.vibrate / navigator.wakeLock -------------------------------------

export const vibrate = {
  calls: (): (number | number[])[] => [...state().vibrations],
};

export const wakeLock = {
  /** Sentinels requested and not yet released. */
  active: () => state().wakeLocks.filter((l) => !l.released).length,
  requested: () => state().wakeLocks.length,
};

function wakeLockApi() {
  return {
    request: vi.fn(async (type: string = "screen") => {
      const record = { type, released: false };
      state().wakeLocks.push(record);
      const listeners = new Set<() => void>();
      return {
        type,
        get released() {
          return record.released;
        },
        onrelease: null,
        release: async () => {
          if (record.released) return;
          record.released = true;
          for (const fn of listeners) fn();
        },
        addEventListener: (_t: string, fn: () => void) => listeners.add(fn),
        removeEventListener: (_t: string, fn: () => void) => listeners.delete(fn),
      };
    }),
  };
}

// ---- requestAnimationFrame (driven by vi fake timers when enabled) ---------------

const FRAME_MS = 16;
function requestAnimationFrameMock(cb: FrameRequestCallback): number {
  // Looks up setTimeout at call time, so vi.useFakeTimers() + advanceTimersByTime drive frames.
  return globalThis.setTimeout(() => cb(performance.now()), FRAME_MS) as unknown as number;
}
function cancelAnimationFrameMock(id: number): void {
  globalThis.clearTimeout(id);
}

// ---- install / reset ------------------------------------------------------------

function define(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
}

function install(): void {
  const s = state();
  s.media = defaults();
  s.mqls = [];
  s.vibrations = [];
  s.wakeLocks = [];
  MockResizeObserver.instances = [];
  MockIntersectionObserver.instances = [];
  define(globalThis, "matchMedia", matchMedia);
  define(globalThis, "ResizeObserver", MockResizeObserver);
  define(globalThis, "IntersectionObserver", MockIntersectionObserver);
  define(globalThis, "requestAnimationFrame", requestAnimationFrameMock);
  define(globalThis, "cancelAnimationFrame", cancelAnimationFrameMock);
  if (typeof window !== "undefined" && window !== globalThis) {
    define(window, "matchMedia", matchMedia);
    define(window, "requestAnimationFrame", requestAnimationFrameMock);
    define(window, "cancelAnimationFrame", cancelAnimationFrameMock);
  }
  if (typeof navigator !== "undefined") {
    define(
      navigator,
      "vibrate",
      vi.fn((pattern: number | number[]) => {
        state().vibrations.push(pattern);
        return true;
      }),
    );
    define(navigator, "wakeLock", wakeLockApi());
  }
}

install();
beforeEach(install);
afterEach(() => {
  cleanup();
});

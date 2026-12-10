// Android back navigation (#075). Overlays register as "layers" while open; the hardware
// back button closes the innermost one (search -> modal sheet -> inspector -> expanded
// sheet ...), then returns to the Map tab, and only then leaves the app.
// Today, without this, back exits the app from any overlay.

import { App as CapApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { useEffect, useRef } from "react";

export interface BackLayer {
  id: number;
  close: () => void;
}

export type BackAction = { type: "push"; layer: BackLayer } | { type: "remove"; id: number };

/** Pure stack reducer: layers in opening order, innermost last. */
export function backReducer(stack: readonly BackLayer[], action: BackAction): BackLayer[] {
  switch (action.type) {
    case "push":
      return [...stack.filter((l) => l.id !== action.layer.id), action.layer];
    case "remove":
      return stack.filter((l) => l.id !== action.id);
  }
}

export type BackOutcome = "layer" | "tab" | "exit";

/** What one back press does, given the open layers and the current tab. */
export function decideBack(stack: readonly BackLayer[], onMapTab: boolean): BackOutcome {
  if (stack.length) return "layer";
  return onMapTab ? "exit" : "tab";
}

// ---- The app's single stack --------------------------------------------------------------

let stack: BackLayer[] = [];
let nextId = 1;

export function backLayers(): readonly BackLayer[] {
  return stack;
}

export function resetBackStack(): void {
  stack = [];
}

export function pushLayer(close: () => void): number {
  const id = nextId++;
  stack = backReducer(stack, { type: "push", layer: { id, close } });
  return id;
}

export function removeLayer(id: number): void {
  stack = backReducer(stack, { type: "remove", id });
}

/**
 * Handle one back press: close the innermost layer, else go to the Map tab, else exit.
 * Returns what happened.
 */
export function handleBack(opts: { onMapTab: boolean; goMap: () => void; exit: () => void }): BackOutcome {
  const outcome = decideBack(stack, opts.onMapTab);
  if (outcome === "layer") {
    const top = stack[stack.length - 1];
    removeLayer(top.id);
    top.close();
  } else if (outcome === "tab") {
    opts.goMap();
  } else {
    opts.exit();
  }
  return outcome;
}

/**
 * Register an overlay while `open`: back calls `close` (the latest one passed).
 * Layers opened later are closed first.
 */
export function useBackLayer(open: boolean, close: () => void): void {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open) return;
    const id = pushLayer(() => closeRef.current());
    return () => removeLayer(id);
  }, [open]);
}

// ---- Capacitor App plugin (`@capacitor/app`) ----------------------------------------------

interface ListenerHandle {
  remove: () => Promise<void> | void;
}
interface AppPlugin {
  addListener: (event: "backButton", cb: (e: { canGoBack: boolean }) => void) => Promise<ListenerHandle> | ListenerHandle;
  exitApp: () => Promise<void> | void;
}

/**
 * The App plugin: the bridge's registered instance when one is injected (older WebViews,
 * tests), else `@capacitor/app` on a native platform. `null` on the web, where there is no
 * hardware back button to listen for.
 */
function appPlugin(): AppPlugin | null {
  const w = globalThis as { Capacitor?: { Plugins?: { App?: AppPlugin } } };
  const bridged = w.Capacitor?.Plugins?.App;
  if (bridged && typeof bridged.addListener === "function") return bridged;
  try {
    if (Capacitor.isNativePlatform()) return CapApp as unknown as AppPlugin;
  } catch {
    // No Capacitor runtime (unit tests, plain browser): fall through.
  }
  return null;
}

/**
 * Listen for the Android back button. `onBack` gets an `exit` that closes the app.
 * Returns an unsubscribe function; a no-op on the web.
 */
export function installBackButton(onBack: (exit: () => void) => void): () => void {
  const app = appPlugin();
  if (!app) return () => undefined;
  let handle: ListenerHandle | null = null;
  let removed = false;
  const exit = () => void app.exitApp();
  void Promise.resolve(app.addListener("backButton", () => onBack(exit))).then((h) => {
    handle = h;
    if (removed) void h.remove();
  });
  return () => {
    removed = true;
    if (handle) void handle.remove();
  };
}

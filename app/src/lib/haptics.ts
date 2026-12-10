// Native haptics (#170): alert success/warning and a light selection tick. Uses the
// `@capacitor/haptics` plugin through the Capacitor global (no static import, so this compiles
// and runs on the web whatever package.json holds), falling back to `navigator.vibrate`.
// Selection ticks are off in `html.lowfx` / reduced motion; alerts always fire.
import { isReducedMotion } from "../motion/useReducedMotion";

interface HapticsPlugin {
  notification(o: { type: "SUCCESS" | "WARNING" | "ERROR" }): Promise<void>;
  impact?(o: { style: "LIGHT" | "MEDIUM" | "HEAVY" }): Promise<void>;
  selectionChanged?(): Promise<void>;
}

export const VIBRATE_PATTERNS = {
  success: [40, 60, 40],
  warning: [120, 80, 120],
  select: 10,
} as const;

function plugin(): HapticsPlugin | null {
  const cap = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean; Plugins?: { Haptics?: HapticsPlugin } } }).Capacitor;
  return cap?.isNativePlatform?.() && cap.Plugins?.Haptics ? cap.Plugins.Haptics : null;
}

function vibrate(pattern: number | readonly number[]): boolean {
  try {
    const nav = typeof navigator !== "undefined" ? (navigator as Navigator & { vibrate?: (p: number | number[]) => boolean }) : null;
    return !!nav?.vibrate?.(typeof pattern === "number" ? pattern : [...pattern]);
  } catch {
    return false;
  }
}

/** Alert pattern. Resolves true when something buzzed (or the native call succeeded). */
export async function hapticAlert(kind: "success" | "warning"): Promise<boolean> {
  const p = plugin();
  if (p) {
    try {
      await p.notification({ type: kind === "success" ? "SUCCESS" : "WARNING" });
      return true;
    } catch {
      // Fall through to the web fallback.
    }
  }
  return vibrate(VIBRATE_PATTERNS[kind]);
}

/** Light selection tick (segmented changes, ride start). Off under lowfx/reduced motion. */
export async function hapticSelect(): Promise<boolean> {
  if (isReducedMotion()) return false;
  const p = plugin();
  if (p) {
    try {
      if (p.selectionChanged) await p.selectionChanged();
      else await p.impact?.({ style: "LIGHT" });
      return true;
    } catch {
      // Fall through.
    }
  }
  return vibrate(VIBRATE_PATTERNS.select);
}

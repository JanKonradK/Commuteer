// Staggered entrances (#291). Rows rise in on FIRST MOUNT only: opacity 0 -> 1, translateY
// 8 -> 0, 320 ms ease-out, `--i` x 35 ms delay. A refresh (new data for the same list) never
// re-runs it, and nothing animates under reduced motion / lowfx.
//
//   const stagger = useStagger(departures);
//   departures.map((d, i) => <li key={d.id} {...stagger(i)} />)
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useReducedMotion } from "./useReducedMotion";

export const STAGGER_CLASS = "stagger-in";
export const RISE_MS = 320;
export const STAGGER_STEP_MS = 35;
/** Rows past this index share the last delay, so long lists don't trickle in. */
export const STAGGER_MAX_INDEX = 12;

export const STAGGER_CSS = `
@keyframes rise{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
.${STAGGER_CLASS}{animation:rise ${RISE_MS}ms var(--ease-out,cubic-bezier(.22,1,.36,1)) calc(var(--i,0) * ${STAGGER_STEP_MS}ms) both}
@media (prefers-reduced-motion: reduce){.${STAGGER_CLASS}{animation:none}}
html.lowfx .${STAGGER_CLASS}{animation:none}
`;

let cssInjected = false;
/** Add the keyframes once (styles.css may also define them; duplicates are harmless). */
export function ensureStaggerCss(): void {
  if (cssInjected || typeof document === "undefined") return;
  cssInjected = true;
  const el = document.createElement("style");
  el.dataset.motion = "stagger";
  el.textContent = STAGGER_CSS;
  document.head.appendChild(el);
}

export interface StaggerProps {
  className?: string;
  style: CSSProperties;
}

/**
 * `data` identifies the list's content. The stagger runs for the data present at first mount;
 * once `data` changes (a refresh) or the entrance has finished, rows render without the class.
 */
export function useStagger(data?: unknown): (index: number) => StaggerProps {
  const reduced = useReducedMotion();
  const first = useRef<{ data: unknown } | null>(null);
  if (first.current === null) first.current = { data };
  const [done, setDone] = useState(false);
  const refreshed = !Object.is(first.current.data, data);
  const active = !done && !refreshed && !reduced;

  useEffect(() => {
    ensureStaggerCss();
    const t = setTimeout(() => setDone(true), RISE_MS + STAGGER_STEP_MS * STAGGER_MAX_INDEX + 50);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    if (refreshed) setDone(true);
  }, [refreshed]);

  return (index: number) => {
    const i = Math.max(0, Math.min(index, STAGGER_MAX_INDEX));
    const style = { "--i": i } as CSSProperties;
    return active ? { className: STAGGER_CLASS, style } : { style };
  };
}

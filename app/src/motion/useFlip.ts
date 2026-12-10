// FLIP reorder (#292). Departure/journey lists slide rows to their new position on refresh.
// First (positions from the previous render) -> Last (positions now) -> Invert (translate back)
// -> Play (transition transform to none). Only `transform` animates; `will-change` is set only
// while a row is moving. Under reduced motion / lowfx rows jump instantly.
//
//   const listRef = useFlip<HTMLUListElement>(rows.map((r) => r.id));
//   <ul ref={listRef}>{rows.map((r) => <li key={r.id} data-flip-key={r.id} />)}</ul>
import { useLayoutEffect, useRef, type RefObject } from "react";
import { isReducedMotion } from "./useReducedMotion";

export const FLIP_MS = 300;
export const FLIP_ATTR = "data-flip-key";
/** Ignore sub-pixel jitter. */
const MIN_SHIFT_PX = 0.5;

export interface FlipDelta {
  key: string;
  dx: number;
  dy: number;
}

/** Rows that exist in both snapshots and moved. Pure, for tests. */
export function flipDeltas(prev: ReadonlyMap<string, DOMRect>, next: ReadonlyMap<string, DOMRect>): FlipDelta[] {
  const out: FlipDelta[] = [];
  for (const [key, b] of next) {
    const a = prev.get(key);
    if (!a) continue;
    const dx = a.left - b.left;
    const dy = a.top - b.top;
    if (Math.abs(dx) >= MIN_SHIFT_PX || Math.abs(dy) >= MIN_SHIFT_PX) out.push({ key, dx, dy });
  }
  return out;
}

function measure(root: HTMLElement): Map<string, { el: HTMLElement; rect: DOMRect }> {
  const out = new Map<string, { el: HTMLElement; rect: DOMRect }>();
  root.querySelectorAll<HTMLElement>(`[${FLIP_ATTR}]`).forEach((el) => {
    const key = el.getAttribute(FLIP_ATTR);
    if (key !== null) out.set(key, { el, rect: el.getBoundingClientRect() });
  });
  return out;
}

/**
 * `order` is the list of row keys; the effect runs when it changes. Returns the ref for the
 * list container; rows carry `data-flip-key`.
 */
export function useFlip<T extends HTMLElement>(order: readonly string[]): RefObject<T | null> {
  const ref = useRef<T | null>(null);
  const prev = useRef<Map<string, DOMRect>>(new Map());
  const signature = order.join("\u0000");

  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const now = measure(root);
    const nextRects = new Map([...now].map(([k, v]) => [k, v.rect]));
    const deltas = isReducedMotion() ? [] : flipDeltas(prev.current, nextRects);
    prev.current = nextRects;
    if (!deltas.length) return;

    const moving: HTMLElement[] = [];
    for (const { key, dx, dy } of deltas) {
      const el = now.get(key)?.el;
      if (!el) continue;
      el.style.transition = "none";
      el.style.willChange = "transform";
      el.style.transform = `translate(${dx}px, ${dy}px)`;
      moving.push(el);
    }
    // Commit the inverted position before playing.
    void root.offsetHeight;
    const timers: ReturnType<typeof setTimeout>[] = [];
    for (const el of moving) {
      el.style.transition = `transform ${FLIP_MS}ms var(--ease-out, cubic-bezier(0.22, 1, 0.36, 1))`;
      el.style.transform = "";
      timers.push(
        setTimeout(() => {
          el.style.transition = "";
          el.style.willChange = "";
        }, FLIP_MS + 50),
      );
    }
    return () => {
      timers.forEach(clearTimeout);
      for (const el of moving) el.style.willChange = "";
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  return ref;
}

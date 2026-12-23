// The map panel's heights: folded, half, and full. It is always laid out at full height and slid
// down out of sight, so moving it never lays anything out again. It follows the finger from
// anywhere on it, keeps the finger's speed when let go, and can be caught again on the way. Its
// content scrolls once it is full height: a drag that reaches the top carries on as a scroll.

import { type PointerEvent, type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { hapticSelect } from "../lib/haptics";
import { SpringValue } from "../motion/spring";
import { isReducedMotion } from "../motion/useReducedMotion";

/** Further than this is a drag, less is a tap. */
const TAP_PX = 6;
/** A flick this fast (px/ms) counts however short it was. */
const FLICK = 0.45;
const FOLDED_H = 86;
/** The panel's spring. Rows that open inside it (Collapse) use the same one. */
export const SPRING = { stiffness: 380, damping: 38 };
/** How far ahead of a moving finger to look, in ms. */
const LOOK_AHEAD_MS = 150;
/** Space under an opened card, so the next one shows. The button over the panel's end comes on top (--foot). */
const PEEK = 4;
/** What an opened card leaves free above it, on a phone tall enough, so the route stays readable. */
const MAP_LEFT = 118, TALL = 640;

/** "open" ends just under an opened card, so the map keeps what the card does not need. */
export type Detent = "folded" | "half" | "open" | "full";

/** Where a panel showing `shown` px comes to rest when let go at `speed` px/ms (down is positive). */
export function landing(shown: number, speed: number, stops: readonly (readonly [Detent, number])[]): Detent {
  const to = shown - speed * LOOK_AHEAD_MS;
  // A flick always leaves the height it started from.
  const beyond = Math.abs(speed) > FLICK ? stops.filter(([, h]) => (speed < 0 ? h > shown + 1 : h < shown - 1)) : [];
  return (beyond.length ? beyond : stops).reduce((a, b) => (Math.abs(b[1] - to) < Math.abs(a[1] - to) ? b : a))[0];
}

/** On its side the phone shows the panel as a column that simply scrolls. */
export const isSideways = () => window.innerHeight <= 500 && window.innerWidth > window.innerHeight;
const halfOf = () => Math.round(window.innerHeight * 0.47);

/** Where `row` ends in the panel's content, once every card has its final size. */
function endOf(el: HTMLElement, row: HTMLElement): number {
  // By layout, not as drawn: the panel may still be growing out of its button.
  let h = row.offsetTop + row.offsetHeight, p = row.offsetParent as HTMLElement | null;
  while (p && p !== el && el.contains(p)) { h += p.offsetTop; p = p.offsetParent as HTMLElement | null; }
  if (p !== el) h -= el.offsetTop;
  // Cards above it may still be closing, and its own steps opening.
  for (const part of el.querySelectorAll<HTMLElement>(".route-card > .collapse, .home-top > .collapse, .directions-panel > .collapse")) {
    if (row.contains(part) || part.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) h += (part.inert ? 0 : part.scrollHeight) - part.offsetHeight;
  }
  return h;
}
/** The panel's height when it ends just under `row`: over the button, or with the same air the panel has at its end. */
function heightTo(el: HTMLElement, row: HTMLElement): number {
  const foot = parseFloat(getComputedStyle(el).getPropertyValue("--foot")) || 0;
  return endOf(el, row) + (foot ? PEEK + foot : 14);
}
const openHeight = (el: HTMLElement): number => {
  const card = el.querySelector<HTMLElement>(".route-card.open");
  return card ? heightTo(el, card) : 0;
};

/** Where `card`, once it is open, starts and ends in the panel's content, and how much of that a
 *  full panel shows. */
export function opensTo(el: HTMLElement, card: HTMLElement): { top: number; end: number; shows: number } {
  let h = card.offsetHeight;
  for (const part of card.querySelectorAll<HTMLElement>(":scope > .collapse")) h += (part.inert ? 0 : part.scrollHeight) - part.offsetHeight;
  return { top: endOf(el, card) - h, end: heightTo(el, card), shows: isSideways() ? el.clientHeight : parseFloat(getComputedStyle(el).maxHeight) || el.clientHeight };
}

/** The room between the bar on top of the map and the tab bar. */
const roomIn = (el: HTMLElement) => ({
  bar: el.closest(".map-screen")?.querySelector(".map-top > *")?.getBoundingClientRect().bottom ?? 0,
  foot: el.closest(".map-bottom")?.getBoundingClientRect().bottom ?? 0,
});
/** Map that is left when the first trip is worth more than half the screen: under an open choice, and by itself. */
const TRAY_MAP = 160, CARD_MAP = 128;

/** Half the screen, give or take: it ends under a whole row instead of cutting one. */
function halfHeight(el: HTMLElement): number {
  const half = halfOf(), { bar, foot } = roomIn(el);
  const first = [...el.querySelectorAll<HTMLElement>(".route-card")].find((c) => c.offsetParent);
  // A choice open in the planner shows whole, with the first trip under it where that leaves enough map.
  const tray = el.querySelector<HTMLElement>(".directions-panel > .collapse:not([inert])");
  // With no trip, what is said instead shows too.
  const fits = first && foot - bar - heightTo(el, first) >= (tray ? TRAY_MAP : CARD_MAP) ? heightTo(el, first) : 0;
  const least = fits || (tray ? Math.max(heightTo(el, tray), first ? 0 : Math.min(el.offsetHeight, foot - bar - TRAY_MAP)) : 0);
  let best = 0;
  for (const row of el.querySelectorAll<HTMLElement>(".route-card, .best-stop-card, .onboard-stop, .layer-row, .route-row, .board-row, .route-strip li")) {
    if (!row.offsetParent) continue;
    const h = heightTo(el, row);
    if (h > half + 32) continue; // a long card may still have a row that fits
    best = h;
  }
  if (tray || (!best && fits)) return Math.round(Math.max(least, best));
  return best > half - 160 ? Math.round(best) : half;
}

/** `movers` are what slides: the panel with what is under it, and the buttons on its edge.
 *  `onMove` hears how much of the panel shows on every frame, when it comes to rest, and
 *  whether a finger has it. */
export function useSheetDrag(sheet: RefObject<HTMLDivElement | null>, detent: Detent, setDetent: (d: Detent) => void, onMove: (shown: number, rests: boolean, held: boolean) => void, ...movers: RefObject<HTMLElement | null>[]) {
  const moving = useRef(movers);
  moving.current = movers;
  const told = useRef(onMove);
  told.current = onMove;
  /** How much of the panel shows at `d`. */
  const heightAt = useCallback((d: Detent) => {
    const el = sheet.current;
    const h = el?.offsetHeight ?? 0;
    if (!el || d === "full") return h;
    if (d === "half") return Math.min(h, halfHeight(el));
    if (d === "folded") return Math.min(h, FOLDED_H);
    // What the panel may grow to, not what it is: the steps are still opening.
    const most = parseFloat(getComputedStyle(el).maxHeight) || h;
    const { bar, foot } = roomIn(el);
    return Math.min(most, Math.max(halfHeight(el), Math.min(openHeight(el), foot > TALL ? foot - bar - MAP_LEFT : most)));
  }, [sheet]);
  const now = useRef(detent);
  now.current = detent;
  const total = useRef(0);
  const from = useRef<{ y: number; at: number } | null>(null);
  const dy = useRef(0);
  const last = useRef({ y: 0, t: 0, speed: 0 });
  const stopFling = useRef<(() => void) | null>(null);

  const paint = useCallback((y: number) => {
    const t = isSideways() || !y ? "" : `translate3d(0, ${y.toFixed(1)}px, 0)`;
    for (const m of moving.current) if (m.current) m.current.style.transform = t;
    told.current((sheet.current?.offsetHeight ?? 0) - y, !from.current && !spring.current?.animating, !!from.current);
  }, [sheet]);
  const spring = useRef<SpringValue | null>(null);
  spring.current ??= new SpringValue(0, { ...SPRING, rest: { x: 0.4, v: 4 } }, paint);
  const settle = useCallback((d: Detent, velocity = 0) => {
    const y = (sheet.current?.offsetHeight ?? 0) - heightAt(d);
    if (isReducedMotion() || isSideways()) spring.current!.jump(y);
    else spring.current!.to(y, { velocity });
  }, [sheet, heightAt]);

  // Content that grows or shrinks keeps the panel's top edge where it was.
  useLayoutEffect(() => {
    const el = sheet.current;
    if (!el) return;
    const fit = () => {
      if (isSideways()) {
        // It ends under a whole card, with its button right below.
        const room = el.closest(".map-bottom")?.clientHeight ?? 0;
        const fits = el.querySelector(".route-card.open") ? [] : [...el.querySelectorAll<HTMLElement>(".home-routes .route-card")].filter((c) => c.offsetParent).map((c) => heightTo(el, c)).filter((x) => x <= room);
        el.style.maxHeight = fits.length ? `${Math.round(fits[fits.length - 1])}px` : "";
      } else el.style.maxHeight = "";
      const h = el.offsetHeight;
      const grew = h - total.current;
      const first = !total.current;
      total.current = h;
      if (!h) return;
      const s = spring.current!;
      if (from.current) { from.current.at += grew; s.jump(s.value + grew); return; }
      const y = h - heightAt(now.current);
      if (first || isReducedMotion() || isSideways()) s.jump(y);
      else if (grew || s.animating || Math.abs(s.value - y) > 1) s.shift(grew, y);
    };
    fit();
    addEventListener("resize", fit);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    // The whole box: room made for the button over its end counts too.
    ro?.observe(el, { box: "border-box" });
    // New rows can move where half height ends without making the panel any longer.
    let soon = 0;
    const rows = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => { soon ||= requestAnimationFrame(() => { soon = 0; fit(); }); });
    rows?.observe(el, { childList: true, subtree: true });
    return () => { removeEventListener("resize", fit); ro?.disconnect(); rows?.disconnect(); cancelAnimationFrame(soon); spring.current?.stop(); stopFling.current?.(); };
  }, [sheet, heightAt, settle]);

  /** Back to the start of the content, gliding there while the panel moves. */
  const toTop = (el: HTMLElement) => {
    stopFling.current?.();
    if (!el.scrollTop || isReducedMotion()) { el.scrollTop = 0; return; }
    let t0 = performance.now(), id = 0;
    const step = (t: number) => {
      const left = el.scrollTop * Math.exp(-Math.max(0, t - t0) / 60);
      t0 = t;
      el.scrollTop = left < 1 ? 0 : left;
      if (el.scrollTop > 0) id = requestAnimationFrame(step);
    };
    id = requestAnimationFrame(step);
    stopFling.current = () => { cancelAnimationFrame(id); if (now.current !== "full") el.scrollTop = 0; };
  };
  const released = useRef(0);
  useLayoutEffect(() => {
    // Steps that end below the raised panel get the whole height, where they can be scrolled to.
    if (detent === "open" && sheet.current && !isSideways() && openHeight(sheet.current) > heightAt("open") + 8) { setDetent("full"); return; }
    if (detent !== "full" && sheet.current) toTop(sheet.current);
    settle(detent, released.current);
    released.current = 0;
  }, [detent, settle, sheet, heightAt, setDetent]);

  /** The heights it can rest at, without those that would look the same. */
  const stops = () => {
    const all = (["folded", "half", "open", "full"] as const).filter((d) => d !== "open" || sheet.current?.querySelector(".route-card.open"));
    return all.map((d) => [d, heightAt(d)] as const).filter(([, h], i, list) => i === 0 || h > list[i - 1][1] + 8);
  };
  /** Held by the handle: only the panel moves, its content stays where it was scrolled to. */
  const byHandle = useRef(false);
  const start = (y: number, handle = false) => {
    byHandle.current = handle;
    stopFling.current?.();
    spring.current!.stop();
    from.current = { y, at: spring.current!.value };
    dy.current = 0;
    last.current = { y, t: performance.now(), speed: 0 };
  };
  const move = (y: number) => {
    const el = sheet.current;
    if (!from.current || !el) return;
    dy.current = y - from.current.y;
    const t = performance.now();
    if (t > last.current.t + 2) last.current = { y, t, speed: 0.6 * ((y - last.current.y) / (t - last.current.t)) + 0.4 * last.current.speed };
    const to = from.current.at + dy.current;
    const room = el.scrollHeight - el.clientHeight;
    // Past the top it scrolls; with nothing to scroll it gives a little and stops.
    if (!byHandle.current) el.scrollTop = to < 0 ? Math.min(-to, room) : 0;
    const low = Math.max(0, el.offsetHeight - FOLDED_H);
    // Below its lowest height it gives a little too.
    spring.current!.jump(to >= 0 ? (to > low ? Math.min(low + (to - low) * 0.12, Math.max(low, el.offsetHeight - 64)) : to) : room > 0 && !byHandle.current ? 0 : to * 0.12);
  };
  const fling = (el: HTMLElement, speed: number) => {
    let v = -speed, t0 = performance.now(), id = 0;
    const step = (t: number) => {
      const dt = Math.min(34, t - t0);
      t0 = t;
      el.scrollTop += v * dt;
      v *= Math.exp(-dt / 325);
      if (Math.abs(v) > 0.02) id = requestAnimationFrame(step);
    };
    id = requestAnimationFrame(step);
    stopFling.current = () => cancelAnimationFrame(id);
  };
  const go = (d: Detent, speed = 0) => {
    from.current = null;
    if (d === detent) settle(d, speed * 1000);
    else { released.current = speed * 1000; setDetent(d); void hapticSelect(); }
  };
  const end = () => {
    if (!from.current) return;
    // A finger that stopped before lifting is not a flick.
    const speed = performance.now() - last.current.t > 80 ? 0 : last.current.speed;
    const el = sheet.current;
    if (Math.abs(dy.current) < TAP_PX) return go(detent);
    if (el && el.scrollTop > 0 && !byHandle.current) {
      if (speed < 0 && !isReducedMotion()) fling(el, speed);
      return go("full");
    }
    go(landing((el?.offsetHeight ?? 0) - spring.current!.value, speed, stops()), speed);
  };

  // Dragging by the content. Sideways moves belong to rows that scroll sideways.
  const hand = useRef({ start, move, end, go, detent });
  hand.current = { start, move, end, go, detent };
  useEffect(() => {
    const el = sheet.current;
    if (!el) return;
    let at: { x: number; y: number } | null = null;
    let mine = false;
    /** It is scrolling its content; at the top the same finger takes the panel down. */
    let scrolling = false;
    const onStart = (e: TouchEvent) => {
      stopFling.current?.();
      scrolling = false;
      const skip = isSideways() || (e.target as Element).closest?.(".sheet-handle, input, select, textarea");
      at = e.touches.length === 1 && !skip ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
      // Catching it on the way stops it there; that is not a tap on what is under the finger.
      mine = !!at && spring.current!.animating && Math.abs(spring.current!.velocity) > 120;
      if (mine) hand.current.start(at!.y);
    };
    const onMove = (e: TouchEvent) => {
      if (!at) return;
      const { clientX: x, clientY: y } = e.touches[0];
      if (scrolling) {
        if (el.scrollTop > 0 || y <= last.current.y) { last.current.y = y; return; }
        scrolling = false;
        mine = true;
        hand.current.start(y);
      }
      if (!mine) {
        const mx = x - at.x, my = y - at.y;
        if (Math.hypot(mx, my) < TAP_PX) return;
        const scrolls = hand.current.detent === "full" && !(my > 0 && el.scrollTop <= 0);
        if (Math.abs(mx) > Math.abs(my)) { at = null; return; }
        if (scrolls) { scrolling = true; last.current.y = y; return; }
        if (!e.cancelable) { at = null; return; }
        mine = true;
        hand.current.start(y);
      }
      if (e.cancelable) e.preventDefault();
      hand.current.move(y);
    };
    const onEnd = (e: TouchEvent) => {
      if (mine) { if (e.cancelable) e.preventDefault(); hand.current.end(); }
      at = null; mine = false; scrolling = false;
    };
    const onCancel = () => { if (mine) hand.current.go(hand.current.detent); at = null; mine = false; scrolling = false; };
    // Keyboard focus may land on something below the edge: show it.
    const onFocus = (e: FocusEvent) => {
      const t = e.target as Element;
      if (hand.current.detent === "full" || isSideways() || !t.matches?.(":focus-visible")) return;
      if (t.getBoundingClientRect().bottom > (el.closest(".map-bottom")?.getBoundingClientRect().bottom ?? window.innerHeight)) hand.current.go("full");
    };
    el.addEventListener("touchstart", onStart, { passive: true });
    el.addEventListener("touchmove", onMove, { passive: false });
    el.addEventListener("touchend", onEnd);
    el.addEventListener("touchcancel", onCancel);
    el.addEventListener("focusin", onFocus);
    return () => {
      el.removeEventListener("touchstart", onStart);
      el.removeEventListener("touchmove", onMove);
      el.removeEventListener("touchend", onEnd);
      el.removeEventListener("touchcancel", onCancel);
      el.removeEventListener("focusin", onFocus);
    };
  }, [sheet]);

  return {
    heightAt,
    handle: {
      onPointerDown: (e: PointerEvent<HTMLButtonElement>) => {
        e.currentTarget.setPointerCapture?.(e.pointerId);
        start(e.clientY, true);
      },
      onPointerMove: (e: PointerEvent<HTMLButtonElement>) => move(e.clientY),
      onPointerUp: end,
      onPointerCancel: () => go(detent),
      // Also the keyboard path: Enter and Space arrive as clicks.
      onClick: () => {
        // A tap goes one height up, and from the top back to half.
        if (Math.abs(dy.current) < TAP_PX) {
          const all = stops().map(([d]) => d);
          const at = all.indexOf(detent);
          go(at < 0 ? "half" : all[at + 1] ?? (detent === "half" ? "folded" : "half"));
        }
        dy.current = 0;
      },
    },
  };
}

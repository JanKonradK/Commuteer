// Spring bottom sheet (#238), gesture arbitration with Leaflet (#239) and keyboard a11y (#240).
// Pointer events; release velocity from the last 100 ms; target = pos + v·0.2 → nearest snap
// (collapsed 96 px, half 46 vh, expanded 88 vh); `snappy` spring; rubber-band ×0.55 past the
// ends; when expanded and the content is scrolled, the content keeps the gesture.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { SpringValue } from "../motion/spring";
import { useReducedMotion } from "../motion/useReducedMotion";

export type SheetSnap = "collapsed" | "half" | "expanded";
export const SNAP_ORDER: readonly SheetSnap[] = ["collapsed", "half", "expanded"];

export const COLLAPSED_PX = 96;
export const HALF_VH = 0.46;
export const EXPANDED_VH = 0.88;
export const VELOCITY_WINDOW_MS = 100;
export const PROJECTION_S = 0.2;
export const RUBBER_BAND = 0.55;
/** Pixels of movement before a press becomes a drag (so taps still reach content). */
const DRAG_SLOP_PX = 6;

export type SnapHeights = Record<SheetSnap, number>;

export function snapHeights(viewportH: number): SnapHeights {
  return {
    collapsed: COLLAPSED_PX,
    half: Math.max(COLLAPSED_PX, Math.round(viewportH * HALF_VH)),
    expanded: Math.max(COLLAPSED_PX, Math.round(viewportH * EXPANDED_VH)),
  };
}

/** Nearest snap to the projected height `pos + v·0.2` (heights in px, v in px/s, up = +). */
export function resolveSnap(posPx: number, velocityPxS: number, heights: SnapHeights): SheetSnap {
  const projected = posPx + velocityPxS * PROJECTION_S;
  let best: SheetSnap = "collapsed";
  for (const s of SNAP_ORDER) if (Math.abs(heights[s] - projected) < Math.abs(heights[best] - projected)) best = s;
  return best;
}

/** Height while dragging: movement past either end only counts ×0.55. */
export function rubberBand(h: number, min: number, max: number): number {
  if (h > max) return max + (h - max) * RUBBER_BAND;
  if (h < min) return min - (min - h) * RUBBER_BAND;
  return h;
}

export interface Sample {
  t: number;
  h: number;
}

/** Velocity (px/s) over the samples in the last 100 ms before `now`. */
export function releaseVelocity(samples: readonly Sample[], now: number): number {
  const recent = samples.filter((s) => now - s.t <= VELOCITY_WINDOW_MS);
  if (recent.length < 2) return 0;
  const first = recent[0];
  const last = recent[recent.length - 1];
  const dt = last.t - first.t;
  return dt > 0 ? ((last.h - first.h) / dt) * 1000 : 0;
}

export function stepSnap(snap: SheetSnap, dir: 1 | -1): SheetSnap {
  const i = SNAP_ORDER.indexOf(snap) + dir;
  return SNAP_ORDER[Math.min(SNAP_ORDER.length - 1, Math.max(0, i))];
}

/** The content should scroll instead of the sheet: expanded and already scrolled, or pushing up. */
export function contentOwnsGesture(snap: SheetSnap, scrollTop: number, dyDown: number): boolean {
  return snap === "expanded" && (scrollTop > 0 || dyDown < 0);
}

export interface BottomSheetProps {
  title: ReactNode;
  children?: ReactNode;
  /** Controlled snap. Without it the sheet manages its own, starting at `initialSnap`. */
  snap?: SheetSnap;
  initialSnap?: SheetSnap;
  onSnapChange?: (snap: SheetSnap, heightPx: number) => void;
  /** True while a drag is active: MapView disables `map.dragging` meanwhile (#239). */
  onDragActiveChange?: (active: boolean) => void;
  /** Visible height on every frame (for `fitBounds` padding, #146). */
  onHeightChange?: (heightPx: number) => void;
  /** Override heights (tests, embedded sheets). */
  heights?: SnapHeights;
  className?: string;
}

function useViewportHeight(): number {
  const [h, setH] = useState(() => (typeof window !== "undefined" ? window.innerHeight : 800));
  useEffect(() => {
    const onResize = () => setH(window.innerHeight);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return h;
}

export function BottomSheet({
  title,
  children,
  snap: controlled,
  initialSnap = "collapsed",
  onSnapChange,
  onDragActiveChange,
  onHeightChange,
  heights: heightsProp,
  className,
}: BottomSheetProps) {
  const reduced = useReducedMotion();
  const vh = useViewportHeight();
  const heights = heightsProp ?? snapHeights(vh);
  const [own, setOwn] = useState<SheetSnap>(initialSnap);
  const snap = controlled ?? own;
  const titleId = useId();
  const contentId = useId();

  const root = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const spring = useRef<SpringValue | null>(null);
  const heightsRef = useRef(heights);
  heightsRef.current = heights;
  const callbacks = useRef({ onSnapChange, onDragActiveChange, onHeightChange });
  callbacks.current = { onSnapChange, onDragActiveChange, onHeightChange };

  const drag = useRef<{
    id: number;
    startY: number;
    startH: number;
    active: boolean;
    fromContent: boolean;
    samples: Sample[];
  } | null>(null);

  const justDragged = useRef(false);

  const write = useCallback((h: number) => {
    const el = root.current;
    if (!el) return;
    const max = heightsRef.current.expanded;
    el.style.transform = `translate3d(0, ${(max - h).toFixed(1)}px, 0)`;
    el.dataset.height = String(Math.round(h));
    callbacks.current.onHeightChange?.(h);
  }, []);

  const getSpring = useCallback((): SpringValue => {
    spring.current ??= new SpringValue(heightsRef.current[snap], "snappy", (h) => write(h));
    return spring.current;
  }, [snap, write]);

  const commit = useCallback(
    (next: SheetSnap, velocity = 0) => {
      const s = getSpring();
      const target = heightsRef.current[next];
      if (reduced) s.jump(target);
      else s.to(target, { velocity });
      if (controlled === undefined) setOwn(next);
      callbacks.current.onSnapChange?.(next, target);
    },
    [controlled, getSpring, reduced],
  );

  // Follow the controlled snap and viewport changes.
  useLayoutEffect(() => {
    const s = getSpring();
    const target = heights[snap];
    if (drag.current?.active) return;
    if (s.value === target) write(target);
    else if (reduced || !root.current?.dataset.height) s.jump(target);
    else s.to(target);
  }, [snap, heights.collapsed, heights.half, heights.expanded]);

  useEffect(() => () => spring.current?.stop(), []);

  // #239: the map must not see wheel/clicks that land on the sheet.
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    let cancelled = false;
    void import("leaflet")
      .then((m) => {
        if (cancelled) return;
        const L = m.default ?? m;
        L.DomEvent.disableScrollPropagation(el);
        L.DomEvent.disableClickPropagation(el);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const setDragActive = (on: boolean) => {
    root.current?.toggleAttribute("data-dragging", on);
    callbacks.current.onDragActiveChange?.(on);
  };

  const onPointerDown = (e: React.PointerEvent, fromContent: boolean) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const s = getSpring();
    s.stop();
    drag.current = { id: e.pointerId, startY: e.clientY, startH: s.value, active: false, fromContent, samples: [] };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dyDown = e.clientY - d.startY;
    if (!d.active) {
      if (Math.abs(dyDown) < DRAG_SLOP_PX) return;
      if (d.fromContent && contentOwnsGesture(snap, content.current?.scrollTop ?? 0, dyDown)) {
        drag.current = null;
        return;
      }
      d.active = true;
      (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
      setDragActive(true);
    }
    const hs = heightsRef.current;
    const h = rubberBand(d.startH - dyDown, hs.collapsed, hs.expanded);
    d.samples.push({ t: e.timeStamp || performance.now(), h });
    if (d.samples.length > 20) d.samples.shift();
    getSpring().jump(h);
  };

  const onPointerEnd = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    if (!d.active) return;
    (e.currentTarget as Element).releasePointerCapture?.(e.pointerId);
    setDragActive(false);
    justDragged.current = true;
    setTimeout(() => (justDragged.current = false), 0);
    const now = e.timeStamp || performance.now();
    const v = e.type === "pointercancel" ? 0 : releaseVelocity(d.samples, now);
    commit(resolveSnap(getSpring().value, v, heightsRef.current), v);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      commit(stepSnap(snap, e.key === "ArrowUp" ? 1 : -1));
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      commit(e.key === "End" ? "expanded" : "collapsed");
    }
  };

  const toggle = () => commit(snap === "collapsed" ? "half" : "collapsed");

  return (
    <section
      ref={root}
      className={["bottom-sheet", className].filter(Boolean).join(" ")}
      role="region"
      aria-labelledby={titleId}
      data-snap={snap}
      style={{
        position: "fixed",
        left: 0,
        right: 0,
        bottom: 0,
        height: heights.expanded,
        display: "flex",
        flexDirection: "column",
        willChange: "transform",
      }}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
    >
      <button
        type="button"
        className="sheet-handle"
        aria-expanded={snap !== "collapsed"}
        aria-controls={contentId}
        aria-label="Resize panel"
        aria-keyshortcuts="ArrowUp ArrowDown"
        onPointerDown={(e) => onPointerDown(e, false)}
        onClick={() => {
          // A drag that just ended is not a tap.
          if (justDragged.current) return;
          toggle();
        }}
        onKeyDown={onKeyDown}
        style={{ touchAction: "none", minHeight: 32, width: "100%", border: 0, background: "transparent", cursor: "grab" }}
      >
        <span aria-hidden="true" className="sheet-grip" style={{ display: "block", width: 36, height: 4, margin: "0 auto", borderRadius: 2, background: "currentColor", opacity: 0.4 }} />
      </button>
      <h2 id={titleId} className="sheet-title">
        {title}
      </h2>
      <div
        ref={content}
        id={contentId}
        className="sheet-content"
        onPointerDown={(e) => onPointerDown(e, true)}
        style={{ flex: 1, minHeight: 0, overflowY: snap === "expanded" ? "auto" : "hidden", overscrollBehavior: "contain", touchAction: snap === "expanded" ? "pan-y" : "none" }}
      >
        {children}
      </div>
    </section>
  );
}

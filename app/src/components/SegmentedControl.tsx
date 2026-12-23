// Segmented control with a sliding pill (#289). The active item is measured (ResizeObserver)
// and the pill moves with `transform: translateX() scaleX()` on the `snappy` spring. Radio
// semantics: arrows/Home/End move the selection and focus (roving tabindex).
import { useCallback, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { SpringValue } from "../motion/spring";
import { useReducedMotion } from "../motion/useReducedMotion";

export interface SegmentOption<T extends string> {
  value: T;
  label: ReactNode;
  disabled?: boolean;
}

export interface SegmentedControlProps<T extends string> {
  options: readonly SegmentOption<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Accessible name of the group. */
  label: string;
  className?: string;
}

/** The pill's unscaled width; `scaleX` stretches it to the active item. */
export const PILL_BASE_PX = 100;

/** Next enabled index from `from` moving `dir`, wrapping around. */
export function nextEnabled<T extends string>(options: readonly SegmentOption<T>[], from: number, dir: 1 | -1): number {
  const n = options.length;
  for (let k = 1; k <= n; k++) {
    const i = (((from + dir * k) % n) + n) % n;
    if (!options[i].disabled) return i;
  }
  return from;
}

export function pillTransform(x: number, width: number): string {
  return `translateX(${x.toFixed(2)}px) scaleX(${(width / PILL_BASE_PX).toFixed(4)})`;
}

/** Corners that still look round after `scaleX` has stretched the pill. */
export function pillRadius(width: number, radius: number): string {
  return `${((radius * PILL_BASE_PX) / Math.max(1, width)).toFixed(2)}px / ${radius}px`;
}

export function SegmentedControl<T extends string>({ options, value, onChange, label, className }: SegmentedControlProps<T>) {
  const reduced = useReducedMotion();
  const root = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLSpanElement>(null);
  const items = useRef<(HTMLButtonElement | null)[]>([]);
  const geom = useRef({ x: 0, w: 0 });
  const springs = useRef<{ x: SpringValue; w: SpringValue } | null>(null);
  const measured = useRef(false);
  const active = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );

  const paint = useCallback(() => {
    const el = pill.current;
    if (!el) return;
    el.style.transform = pillTransform(geom.current.x, geom.current.w);
    el.style.borderRadius = pillRadius(geom.current.w, 24);
  }, []);

  const measure = useCallback(
    (animateMove: boolean) => {
      const item = items.current[active];
      if (!item) return;
      const x = item.offsetLeft;
      const w = item.offsetWidth;
      springs.current ??= {
        x: new SpringValue(x, "snappy", (v) => {
          geom.current.x = v;
          paint();
        }),
        w: new SpringValue(w, "snappy", (v) => {
          geom.current.w = v;
          paint();
        }),
      };
      const s = springs.current;
      if (!animateMove || reduced || !measured.current) {
        s.x.jump(x);
        s.w.jump(w);
      } else {
        s.x.to(x);
        s.w.to(w);
      }
      measured.current = w > 0 || measured.current;
      if (pill.current) pill.current.dataset.index = String(active);
    },
    [active, paint, reduced],
  );

  useLayoutEffect(() => measure(true), [measure]);

  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined" || !root.current) return;
    // A resize (font load, rotation) re-measures without animating.
    const ro = new ResizeObserver(() => measure(false));
    ro.observe(root.current);
    for (const el of items.current) if (el) ro.observe(el);
    return () => ro.disconnect();
  }, [measure, options.length]);

  useLayoutEffect(
    () => () => {
      springs.current?.x.stop();
      springs.current?.w.stop();
    },
    [],
  );

  const select = (i: number, focus: boolean) => {
    const opt = options[i];
    if (!opt || opt.disabled) return;
    if (focus) items.current[i]?.focus();
    if (opt.value !== value) onChange(opt.value);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    let i: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") i = nextEnabled(options, active, 1);
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") i = nextEnabled(options, active, -1);
    else if (e.key === "Home") i = nextEnabled(options, -1, 1);
    else if (e.key === "End") i = nextEnabled(options, options.length, -1);
    if (i === null) return;
    e.preventDefault();
    select(i, true);
  };

  return (
    <div
      ref={root}
      className={["segmented", className].filter(Boolean).join(" ")}
      role="radiogroup"
      aria-label={label}
      onKeyDown={onKeyDown}
      style={{ position: "relative", isolation: "isolate" }}
    >
      <span
        ref={pill}
        className="seg-pill"
        aria-hidden="true"
        style={{
          position: "absolute",
          top: 4,
          bottom: 4,
          left: 0,
          width: PILL_BASE_PX,
          transformOrigin: "0 50%",
          zIndex: -1,
          pointerEvents: "none",
        }}
      />
      {options.map((o, i) => (
        <button
          key={o.value}
          ref={(el) => {
            items.current[i] = el;
          }}
          type="button"
          role="radio"
          className="seg-item"
          aria-checked={i === active}
          tabIndex={i === active ? 0 : -1}
          disabled={o.disabled}
          onClick={() => select(i, false)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

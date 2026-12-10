// Ring primitive (#237): an SVG progress ring whose `stroke-dashoffset` springs to the new
// fraction. Used for catch chance and the island countdown (remaining / 30-min window).
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { SpringValue } from "../motion/spring";
import { useReducedMotion } from "../motion/useReducedMotion";

export interface RingProps {
  /** 0–100. Values outside the range are clamped. */
  value: number;
  size?: number;
  strokeWidth?: number;
  color?: string;
  trackColor?: string;
  /** Accessible name, e.g. "Catch chance". */
  label: string;
  /** Spoken value, e.g. "82 percent" (defaults to `${value}%`). */
  valueText?: string;
  children?: ReactNode;
  className?: string;
}

export const clampPercent = (v: number): number => (Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 0);

export function ringGeometry(size: number, strokeWidth: number) {
  const r = (size - strokeWidth) / 2;
  return { r, c: 2 * Math.PI * r };
}

export function dashOffset(percent: number, circumference: number): number {
  return circumference * (1 - clampPercent(percent) / 100);
}

export function Ring({
  value,
  size = 40,
  strokeWidth = 4,
  color = "currentColor",
  trackColor = "rgb(255 255 255 / 0.12)",
  label,
  valueText,
  children,
  className,
}: RingProps) {
  const reduced = useReducedMotion();
  const pct = clampPercent(value);
  const { r, c } = ringGeometry(size, strokeWidth);
  const arc = useRef<SVGCircleElement>(null);
  const spring = useRef<SpringValue | null>(null);

  useLayoutEffect(() => {
    const el = arc.current;
    if (!el) return;
    const target = dashOffset(pct, c);
    if (!spring.current) {
      spring.current = new SpringValue(target, "bouncy", (x) => el.setAttribute("stroke-dashoffset", x.toFixed(2)));
      spring.current.jump(target);
      return;
    }
    if (reduced) spring.current.jump(target);
    else spring.current.to(target);
  }, [pct, c, reduced]);

  useLayoutEffect(() => () => spring.current?.stop(), []);

  const half = size / 2;
  return (
    <span
      className={["ring", className].filter(Boolean).join(" ")}
      role="progressbar"
      aria-label={label}
      aria-valuenow={Math.round(pct)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuetext={valueText ?? `${Math.round(pct)}%`}
      style={{ position: "relative", display: "inline-grid", placeItems: "center", width: size, height: size }}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true" style={{ position: "absolute", inset: 0 }}>
        <circle cx={half} cy={half} r={r} fill="none" stroke={trackColor} strokeWidth={strokeWidth} />
        <circle
          ref={arc}
          className="ring-arc"
          cx={half}
          cy={half}
          r={r}
          fill="none"
          stroke={color}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={c.toFixed(2)}
          transform={`rotate(-90 ${half} ${half})`}
        />
      </svg>
      {children != null && <span style={{ position: "relative", fontVariantNumeric: "tabular-nums" }}>{children}</span>}
    </span>
  );
}

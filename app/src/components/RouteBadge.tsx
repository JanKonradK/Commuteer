// Route badge (#260). Fill = route identity from brand.json (#109): A1 cyan, A2 periwinkle,
// rail steel (+ a rail-front icon, so rail never relies on colour alone); any other route uses
// its official pack colour only when resolveRouteColor allows it, else neutral. The text
// colour is whichever of obsidian/white reads better on the fill, and is always >= 4.5:1.
// Status (late/on time) is NEVER the badge fill: that is a separate chip (#247).
import type { CSSProperties } from "react";
import { brand, contrastRatio, resolveRouteColor } from "../brand";

export const BADGE_TEXT_MIN = 4.5;
const DARK_TEXT = brand.obsidian;
const LIGHT_TEXT = brand.mono;

/** Text colour for a fill: the higher-contrast of obsidian and white. */
export function badgeTextColor(fill: string): string {
  return contrastRatio(fill, DARK_TEXT) >= contrastRatio(fill, LIGHT_TEXT) ? DARK_TEXT : LIGHT_TEXT;
}

export function isRailRoute(route: string): boolean {
  const r = route.trim().toUpperCase();
  return r === "RAIL" || r === "TRAIN";
}

export interface RouteBadgeColors {
  fill: string;
  text: string;
  contrast: number;
}

export function routeBadgeColors(route: string, official?: string | null): RouteBadgeColors {
  const fill = resolveRouteColor(route, official);
  const text = badgeTextColor(fill);
  return { fill, text, contrast: contrastRatio(fill, text) };
}

/** Rail-front glyph (24 grid, 2 px stroke, round caps) until icons.tsx gains `rail-front` (#259). */
export function RailFrontIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      className="icon rail-front"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      data-icon="rail-front"
    >
      <rect x="5" y="3" width="14" height="14" rx="3" />
      <path d="M5 10h14" />
      <path d="M9 14h.01M15 14h.01" />
      <path d="m8 21 2-4M16 21l-2-4" />
    </svg>
  );
}

export interface RouteBadgeProps {
  /** Route short name ("A1", "A2", "X20") or "rail". */
  route: string;
  /** Pack `route_color` (with or without #) for non-brand routes. */
  official?: string | null;
  /** Visible text; defaults to the route name ("Rail" for rail). */
  label?: string;
  size?: "sm" | "md";
  className?: string;
}

export function RouteBadge({ route, official, label, size = "md", className }: RouteBadgeProps) {
  const rail = isRailRoute(route);
  const { fill, text } = routeBadgeColors(route, official);
  const shown = label ?? (rail ? "Rail" : route.trim());
  const style: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    minWidth: size === "sm" ? 28 : 34,
    height: size === "sm" ? 20 : 24,
    padding: size === "sm" ? "0 6px" : "0 8px",
    borderRadius: 6,
    background: fill,
    color: text,
    font: `600 ${size === "sm" ? 0.75 : 0.82}rem/1 inherit`,
    fontVariantNumeric: "tabular-nums",
    letterSpacing: "0.01em",
    justifyContent: "center",
    whiteSpace: "nowrap",
  };
  return (
    <span
      className={`route-badge${rail ? " rail" : ""}${className ? ` ${className}` : ""}`}
      style={style}
      data-route={rail ? "rail" : route.trim().toUpperCase()}
      aria-label={rail ? "Rail" : `Route ${route.trim()}`}
    >
      {rail && <RailFrontIcon size={size === "sm" ? 12 : 14} />}
      <span aria-hidden>{shown}</span>
    </span>
  );
}

// Route badge (#260). Every bus route has its own colour, rail is slate and adds
// an icon. White text is at least 4.5:1 on all of them. Status (late, on time) is never the
// badge's colour: that is said in words (#247).
import type { CSSProperties } from "react";
import { Icon } from "../icons";
import { contrastRatio, resolveRouteColor } from "../brand";

export const BADGE_TEXT_MIN = 4.5;
export const BADGE_TEXT = "#FFFFFF";

export function isRailRoute(route: string): boolean {
  const r = route.trim().toUpperCase();
  return r === "RAIL" || r === "TRAIN";
}

export function routeBadgeColors(route: string): { fill: string; text: string; contrast: number } {
  const fill = resolveRouteColor(route);
  return { fill, text: BADGE_TEXT, contrast: contrastRatio(fill, BADGE_TEXT) };
}

export interface RouteBadgeProps {
  /** Route short name ("A1", "A2", "X20") or "rail". */
  route: string;
  /** Visible text; defaults to the route name ("Rail" for rail). */
  label?: string;
  size?: "sm" | "md";
  className?: string;
}

export function RouteBadge({ route, label, size = "md", className }: RouteBadgeProps) {
  const rail = isRailRoute(route);
  const { fill, text } = routeBadgeColors(route);
  const shown = label ?? (rail ? "Rail" : route.trim());
  const style: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    minWidth: size === "sm" ? 28 : 34,
    height: size === "sm" ? 20 : 24,
    padding: size === "sm" ? "0 6px" : "0 8px",
    borderRadius: 8,
    background: fill,
    color: text,
    flex: "none",
    fontWeight: 600,
    fontSize: `${size === "sm" ? 0.75 : 0.85}rem`,
    lineHeight: 1,
    fontVariantNumeric: "tabular-nums",
    letterSpacing: "0.01em",
    justifyContent: "center",
    whiteSpace: "nowrap",
  };
  return (
    <span
      role="img"
      className={`route-badge${rail ? " rail" : ""}${className ? ` ${className}` : ""}`}
      style={style}
      data-route={rail ? "rail" : route.trim().toUpperCase()}
      aria-label={rail ? "Rail" : `Route ${route.trim()}`}
    >
      {rail && <Icon name="rail-front" size={size === "sm" ? 12 : 14} />}
      <span aria-hidden>{shown}</span>
    </span>
  );
}

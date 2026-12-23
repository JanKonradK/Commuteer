// Skeleton loaders (#267): card placeholders instead of "Loading timetable…/Loading…".
// Still blocks, no shimmer: they mark where the content will be.
import { useReducedMotion } from "../motion/useReducedMotion";

export const SHIMMER_MS = 1400;

// Self-contained styles (kept here so the component works before styles.css adopts it).
export const SKELETON_CSS = `
.skeleton-card{background:none;border-radius:0;padding:14px 0;display:grid;gap:10px}
.skeleton-line{position:relative;overflow:hidden;height:12px;border-radius:6px;background:color-mix(in srgb,var(--fg,#F4F4F6) 8%,transparent)}
.skeleton-line.title{height:16px;width:55%}
`;

const LINE_WIDTHS = ["92%", "74%", "84%", "66%"];

export interface SkeletonProps {
  /** Number of cards. */
  cards?: number;
  /** Body lines per card (after the title line). */
  lines?: number;
  /** Accessible loading label. */
  label?: string;
  className?: string;
}

export function Skeleton({ cards = 3, lines = 2, label = "Loading", className }: SkeletonProps) {
  const reduced = useReducedMotion();
  return (
    <div
      className={`skeleton${reduced ? " static" : ""}${className ? ` ${className}` : ""}`}
      role="status"
      aria-busy="true"
      aria-live="polite"
      aria-label={label}
      style={{ display: "grid", gap: 10 }}
    >
      <style>{SKELETON_CSS}</style>
      {Array.from({ length: Math.max(1, cards) }, (_, c) => (
        <div className="skeleton-card" key={c} aria-hidden data-testid="skeleton-card">
          <div className="skeleton-line title" />
          {Array.from({ length: Math.max(0, lines) }, (_, l) => (
            <div className="skeleton-line" key={l} style={{ width: LINE_WIDTHS[(c + l) % LINE_WIDTHS.length] }} />
          ))}
        </div>
      ))}
    </div>
  );
}

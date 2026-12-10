// Skeleton loaders (#267): card placeholders instead of "Loading timetable…/Loading…".
// The shimmer is a gradient band moved with `transform: translateX` (compositor only, 1.4 s);
// it is off under reduced motion (OS or Settings) and `html.lowfx`, leaving a static block.
import { useReducedMotion } from "../motion/useReducedMotion";

export const SHIMMER_MS = 1400;

// Self-contained styles (kept here so the component works before styles.css adopts it).
export const SKELETON_CSS = `
.skeleton-card{background:var(--card,#121219);border-radius:16px;padding:14px 16px;display:grid;gap:10px}
.skeleton-line{position:relative;overflow:hidden;height:12px;border-radius:6px;background:color-mix(in srgb,var(--fg,#F4F4F6) 8%,transparent)}
.skeleton-line.title{height:16px;width:55%}
.skeleton-line::after{content:"";position:absolute;inset:0;transform:translateX(-100%);
background:linear-gradient(90deg,transparent,color-mix(in srgb,var(--fg,#F4F4F6) 10%,transparent),transparent);
animation:skeleton-shimmer ${SHIMMER_MS}ms linear infinite}
.skeleton.static .skeleton-line::after{animation:none;display:none}
@keyframes skeleton-shimmer{to{transform:translateX(100%)}}
@media (prefers-reduced-motion: reduce){.skeleton-line::after{animation:none;display:none}}
html.lowfx .skeleton-line::after{animation:none;display:none}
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

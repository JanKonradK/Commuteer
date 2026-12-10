// The one toast component (#179): springs up above the dock (`bouncy`), a message with an
// optional action ("Ride ended · Undo"), a countdown bar, auto-dismiss after 5 s, and a
// horizontal swipe to dismiss. The countdown pauses while the toast is pressed.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { SpringValue } from "../motion/spring";
import { useReducedMotion } from "../motion/useReducedMotion";

export const TOAST_MS = 5000;
/** Off-screen start offset for the entrance, px below the resting position. */
export const ENTER_OFFSET_PX = 96;
export const SWIPE_DISTANCE_PX = 80;
export const SWIPE_VELOCITY_PX_MS = 0.5;

export interface ToastProps {
  message: ReactNode;
  actionLabel?: string;
  onAction?: () => void;
  /** Called once when the toast leaves (timeout, swipe, close or after the action). */
  onDismiss: (reason: "timeout" | "swipe" | "action") => void;
  durationMs?: number;
  className?: string;
}

/** A swipe dismisses when it travels far enough or is flicked fast enough. */
export function isDismissSwipe(dx: number, dtMs: number): boolean {
  if (Math.abs(dx) >= SWIPE_DISTANCE_PX) return true;
  return dtMs > 0 && Math.abs(dx) / dtMs >= SWIPE_VELOCITY_PX_MS && Math.abs(dx) > 16;
}

export function Toast({ message, actionLabel, onAction, onDismiss, durationMs = TOAST_MS, className }: ToastProps) {
  const reduced = useReducedMotion();
  const root = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLSpanElement>(null);
  const y = useRef<SpringValue | null>(null);
  const x = useRef<SpringValue | null>(null);
  const done = useRef(false);
  const [paused, setPaused] = useState(false);
  const remaining = useRef(durationMs);
  const startedAt = useRef(0);
  const swipe = useRef<{ id: number; x0: number; t0: number; dx: number } | null>(null);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  const paint = () => {
    const el = root.current;
    if (!el) return;
    const dx = x.current?.value ?? 0;
    el.style.transform = `translate3d(${dx.toFixed(1)}px, ${(y.current?.value ?? 0).toFixed(1)}px, 0)`;
    el.style.opacity = String(Math.max(0, 1 - Math.abs(dx) / 240));
  };

  const dismiss = (reason: "timeout" | "swipe" | "action") => {
    if (done.current) return;
    done.current = true;
    onDismissRef.current(reason);
  };

  // Entrance: spring up from below the dock.
  useLayoutEffect(() => {
    y.current = new SpringValue(reduced ? 0 : ENTER_OFFSET_PX, "bouncy", paint);
    x.current = new SpringValue(0, "snappy", paint);
    paint();
    if (!reduced) y.current.to(0);
    return () => {
      y.current?.stop();
      x.current?.stop();
    };
    // Entrance runs once per mount.
  }, []);

  // Countdown: bar shrinks linearly (CSS transition), timer dismisses at the end.
  useEffect(() => {
    if (paused) return;
    startedAt.current = Date.now();
    const el = bar.current;
    if (el) {
      const fraction = remaining.current / durationMs;
      el.style.transition = "none";
      el.style.transform = `scaleX(${fraction})`;
      void el.getBoundingClientRect();
      el.style.transition = reduced ? "none" : `transform ${remaining.current}ms linear`;
      el.style.transform = "scaleX(0)";
    }
    const timer = setTimeout(() => dismiss("timeout"), remaining.current);
    return () => {
      clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (Date.now() - startedAt.current));
      if (el) {
        el.style.transition = "none";
        el.style.transform = `scaleX(${remaining.current / durationMs})`;
      }
    };
  }, [paused, durationMs, reduced]);

  const onPointerDown = (e: React.PointerEvent) => {
    if ((e.target as Element).closest?.("button")) return;
    swipe.current = { id: e.pointerId, x0: e.clientX, t0: e.timeStamp || Date.now(), dx: 0 };
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    setPaused(true);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const s = swipe.current;
    if (!s || s.id !== e.pointerId) return;
    s.dx = e.clientX - s.x0;
    x.current?.jump(s.dx);
  };

  const onPointerEnd = (e: React.PointerEvent) => {
    const s = swipe.current;
    if (!s || s.id !== e.pointerId) return;
    swipe.current = null;
    const dt = (e.timeStamp || Date.now()) - s.t0;
    if (e.type !== "pointercancel" && isDismissSwipe(s.dx, dt)) {
      const out = Math.sign(s.dx || 1) * 420;
      if (reduced) {
        x.current?.jump(out);
        dismiss("swipe");
      } else {
        x.current?.to(out);
        setTimeout(() => dismiss("swipe"), 180);
      }
      return;
    }
    if (reduced) x.current?.jump(0);
    else x.current?.to(0);
    setPaused(false);
  };

  return (
    <div
      ref={root}
      className={["toast", className].filter(Boolean).join(" ")}
      role="status"
      aria-live="polite"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      style={{
        position: "fixed",
        left: 12,
        right: 12,
        bottom: "calc(var(--dock-h, 72px) + 12px + env(safe-area-inset-bottom, 0px))",
        touchAction: "pan-y",
        overflow: "hidden",
        display: "flex",
        alignItems: "center",
        gap: 12,
        willChange: "transform",
      }}
    >
      <span className="toast-message" style={{ flex: 1 }}>
        {message}
      </span>
      {actionLabel && (
        <button
          type="button"
          className="toast-action"
          onClick={() => {
            onAction?.();
            dismiss("action");
          }}
        >
          {actionLabel}
        </button>
      )}
      <span
        ref={bar}
        className="toast-countdown"
        aria-hidden="true"
        style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 2, background: "currentColor", opacity: 0.5, transformOrigin: "0 50%" }}
      />
    </div>
  );
}

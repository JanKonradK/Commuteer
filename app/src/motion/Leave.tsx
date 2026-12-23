// Keeps what was shown, as it was, for the moment it takes to leave. The CSS under `.leaving`
// says how; with reduced motion it goes at once.
import { type ReactNode, useEffect, useRef, useState } from "react";
import { isReducedMotion } from "./useReducedMotion";

export function Leave({ open, ms, children }: { open: boolean; ms: number; children: ReactNode }) {
  const last = useRef<ReactNode>(null);
  const [there, setThere] = useState(open);
  if (open) last.current = children;
  if (open && !there) setThere(true);
  useEffect(() => {
    if (open || !there) return;
    const id = setTimeout(() => { last.current = null; setThere(false); }, isReducedMotion() ? 0 : ms);
    return () => clearTimeout(id);
  }, [open, there, ms]);
  if (!open && (!there || isReducedMotion())) return null;
  return <div className={open ? "staying" : "leaving"} inert={!open} aria-hidden={!open || undefined}>{open ? children : last.current}</div>;
}

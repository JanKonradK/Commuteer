// Opens and closes by growing and shrinking, so the rows below move instead of jumping.
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { glideAt } from "../map/glide";
import { SPRING } from "../map/useSheetDrag";
import { sampleSpringLinear, springDurationMs } from "../motion/spring";
import { isReducedMotion } from "../motion/useReducedMotion";

/** The map panel's own spring, so a card and the panel around it move as one, and a card that
 *  opens takes exactly the room another gives up. */
const EASE = sampleSpringLinear(SPRING.stiffness, SPRING.damping);
const MS = springDurationMs(SPRING.stiffness, SPRING.damping);
/** When the edge has come this part of its way, in ms. */
const reaches = (part: number) => {
  let ms = 0;
  while (ms < MS && glideAt(ms) < part) ms += 8;
  return ms;
};

export function Collapse({ open, children, className }: { open: boolean; children: ReactNode; className?: string }) {
  const [shown, setShown] = useState(open);
  const el = useRef<HTMLDivElement>(null);
  const was = useRef(open);
  /** Its height when a tap turned it round half way. */
  const cut = useRef<number | null>(null);
  if (open && !shown) setShown(true);

  useLayoutEffect(() => {
    const node = el.current;
    if (was.current === open) return;
    was.current = open;
    if (!node?.animate || isReducedMotion()) {
      if (!open) setShown(false);
      return;
    }
    const h = node.scrollHeight, from = cut.current ?? (open ? 0 : h);
    cut.current = null;
    const size = [{ height: `${from}px` }, { height: open ? `${h}px` : "0px" }];
    let a: Animation;
    try {
      a = node.animate(size, { duration: MS, easing: EASE });
    } catch {
      a = node.animate(size, { duration: 280, easing: "cubic-bezier(0.2, 0, 0, 1)" }); // no linear() here
    }
    // A row comes in as most of its room is open: no words cut in half, and no room left empty.
    const top = node.getBoundingClientRect().top;
    const rows = [...node.querySelectorAll<HTMLElement>("li")];
    const fades = !open ? [node.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 80, fill: "forwards" })]
      : (rows.length ? rows : [node]).map((r) => {
        const box = r.getBoundingClientRect(), start = Math.max(0, box.top - top), bottom = Math.min(h, box.bottom - top);
        const seen = rows.length ? start + (bottom - start) * 0.5 : bottom / 2;
        return r.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 90, delay: bottom <= from ? 0 : Math.max(0, reaches(Math.min(0.88, Math.max(0, seen - from) / (h - from)))), fill: "backwards" });
      });
    if (!open) a.onfinish = () => setShown(false);
    for (const x of [a, ...fades]) x.finished?.catch(() => undefined); // cancelling rejects it
    return () => {
      if (a.playState === "running") cut.current = node.offsetHeight;
      a.cancel();
      for (const f of fades) f.cancel();
    };
  }, [open]);

  return shown ? (
    <div ref={el} className={["collapse", className].filter(Boolean).join(" ")} inert={!open}>
      {children}
    </div>
  ) : null;
}

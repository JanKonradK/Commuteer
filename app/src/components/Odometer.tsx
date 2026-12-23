// Odometer numerals (#235, #236): each digit is a vertical 0–9 strip moved by
// `translateY(−n·1em)` on the shared spring, staggered 30 ms per digit. Roll direction follows
// the value (countdowns roll down); an unchanged refresh does not move; a big jump (> 5 units,
// e.g. minutes, or > 3 changed digits) cross-fades instead. Instant under reduced motion.
import { useLayoutEffect, useRef, type CSSProperties } from "react";
import { animate, SpringValue } from "../motion/spring";
import { useReducedMotion } from "../motion/useReducedMotion";

export const STAGGER_MS = 30;
const MINUS = "−";

export type OdometerMode = "none" | "roll" | "fade" | "instant";

export interface OdometerProps {
  value: string | number;
  /** Numeric jump above which the change cross-fades (default 5, e.g. minutes). */
  crossfadeDelta?: number;
  /** Changed-digit count above which the change cross-fades (default 3). */
  crossfadeDigits?: number;
  className?: string;
  style?: CSSProperties;
}

/** Display form: hyphen-minus becomes a true minus sign. */
export function normalizeValue(value: string | number): string {
  return String(value).replace(/-/g, MINUS);
}

/** Numeric reading of a display value: "1:05" → 65 (minutes), "−3" → −3, "45%" → 45. */
export function numericValue(text: string): number | null {
  const t = text.replace(MINUS, "-").trim();
  const clock = /^(-?)(\d+):(\d{2})$/.exec(t);
  if (clock) return (clock[1] ? -1 : 1) * (Number(clock[2]) * 60 + Number(clock[3]));
  const n = parseFloat(t.replace(/[^\d.+-]/g, ""));
  return Number.isFinite(n) ? n : null;
}

/** Digits that differ when both values are right-aligned; extra or missing digits count. */
export function changedDigits(a: string, b: string): number {
  const da = a.replace(/\D/g, "");
  const db = b.replace(/\D/g, "");
  const len = Math.max(da.length, db.length);
  let n = 0;
  for (let i = 1; i <= len; i++) if (da[da.length - i] !== db[db.length - i]) n++;
  return n;
}

/** How a change from `prev` to `next` animates (#236). */
export function changeMode(
  prev: string,
  next: string,
  reduced: boolean,
  crossfadeDelta = 5,
  crossfadeDigits = 3,
): OdometerMode {
  if (prev === next) return "none";
  if (reduced) return "instant";
  const a = numericValue(prev);
  const b = numericValue(next);
  if (a !== null && b !== null && Math.abs(b - a) > crossfadeDelta) return "fade";
  if (changedDigits(prev, next) > crossfadeDigits) return "fade";
  // A different shape (e.g. "9" → "1:00") cannot roll digit by digit.
  if (prev.replace(/\d/g, "0").length !== next.replace(/\d/g, "0").length) return "fade";
  return "roll";
}

/** "down" when the value decreased (countdowns roll down), "up" otherwise. */
export function rollDirection(prev: string, next: string): "up" | "down" {
  const a = numericValue(prev);
  const b = numericValue(next);
  if (a !== null && b !== null) return b < a ? "down" : "up";
  return next < prev ? "down" : "up";
}

// The strip repeats 0–9 three times; at rest a digit sits in the middle copy (index 10–19),
// so a roll can travel up to 9 cells either way and always move in the value's direction.
const STRIP = Array.from({ length: 30 }, (_, i) => i % 10);

const cell: CSSProperties = { display: "block", height: "1em", lineHeight: "1em", textAlign: "center" };

function Digit({ digit, direction, order, reduced }: { digit: number; direction: "up" | "down"; order: number; reduced: boolean }) {
  const strip = useRef<HTMLSpanElement>(null);
  const spring = useRef<SpringValue | null>(null);
  const shown = useRef(digit);

  useLayoutEffect(() => {
    const el = strip.current;
    if (!el) return;
    const write = (index: number) => {
      el.style.transform = `translateY(${-index}em)`;
    };
    spring.current ??= new SpringValue(10 + digit, "snappy", (x, done) => {
      write(x);
      if (!done) return;
      // Re-centre on the middle copy so the next roll has room both ways.
      const settled = 10 + (((Math.round(x) % 10) + 10) % 10);
      if (settled !== x) spring.current?.jump(settled);
    });
    const s = spring.current;
    const from = shown.current;
    shown.current = digit;
    if (from === digit) return;
    if (reduced) {
      s.jump(10 + digit);
      el.dataset.digit = String(digit);
      return;
    }
    const steps = direction === "up" ? (digit - from + 10) % 10 : -((from - digit + 10) % 10);
    const start = Math.round(s.value);
    el.dataset.digit = String(digit);
    const timer = setTimeout(() => s.to(start + steps), order * STAGGER_MS);
    return () => clearTimeout(timer);
  }, [digit, direction, order, reduced]);

  useLayoutEffect(() => {
    const el = strip.current;
    if (el) el.style.transform = `translateY(${-(10 + digit)}em)`;
    return () => spring.current?.stop();
    // Mount-only: the effect above drives later changes.
  }, []);

  return (
    <span className="odo-digit" style={{ display: "inline-block", width: "1ch", height: "1em", overflow: "hidden", verticalAlign: "top" }}>
      <span
        ref={strip}
        className="odo-strip"
        data-digit={digit}
        style={{ display: "block", transition: "none", willChange: reduced ? undefined : "transform" }}
      >
        {STRIP.map((d, i) => (
          <span key={i} style={cell}>
            {d}
          </span>
        ))}
      </span>
    </span>
  );
}

function Glyphs({ text, direction, reduced, roll }: { text: string; direction: "up" | "down"; reduced: boolean; roll: boolean }) {
  const chars = [...text];
  let digitOrder = 0;
  // Key from the right so a digit keeps its identity when the value gains a leading digit.
  return (
    <>
      {chars.map((ch, i) => {
        const key = chars.length - i;
        if (/\d/.test(ch)) {
          const order = digitOrder++;
          return roll ? (
            <Digit key={key} digit={Number(ch)} direction={direction} order={order} reduced={reduced} />
          ) : (
            <span key={key} className="odo-static" style={{ display: "inline-block", width: "1ch", textAlign: "center" }}>
              {ch}
            </span>
          );
        }
        return (
          <span key={`s${key}`} className="odo-sym" style={{ display: "inline-block", whiteSpace: "pre" }}>
            {ch}
          </span>
        );
      })}
    </>
  );
}

export function Odometer({ value, crossfadeDelta = 5, crossfadeDigits = 3, className, style }: OdometerProps) {
  const reduced = useReducedMotion();
  const text = normalizeValue(value);
  const prev = useRef(text);
  const generation = useRef(0);
  const mode = useRef<OdometerMode>("none");
  const direction = useRef<"up" | "down">("up");
  const fadeIn = useRef<HTMLSpanElement>(null);
  const fadeOut = useRef<HTMLSpanElement>(null);
  const outgoing = useRef<string | null>(null);

  if (prev.current !== text) {
    mode.current = changeMode(prev.current, text, reduced, crossfadeDelta, crossfadeDigits);
    direction.current = rollDirection(prev.current, text);
    if (mode.current === "fade") {
      outgoing.current = prev.current;
      generation.current++;
    } else {
      outgoing.current = null;
    }
    prev.current = text;
  } else if (mode.current !== "fade") {
    mode.current = "none";
  }

  const gen = generation.current;
  useLayoutEffect(() => {
    if (gen === 0 || !fadeIn.current) return;
    const inEl = fadeIn.current;
    const outEl = fadeOut.current;
    return animate(0, 1, "gentle", (t, _v, done) => {
      const k = Math.min(1, Math.max(0, t));
      inEl.style.opacity = String(k);
      if (outEl) outEl.style.opacity = String(1 - k);
      if (done && outEl) outEl.style.visibility = "hidden";
    });
  }, [gen]);

  const fading = mode.current === "fade" && outgoing.current !== null && !reduced;
  return (
    <span
      className={["odometer", className].filter(Boolean).join(" ")}
      role="text"
      aria-label={text}
      data-motion={mode.current}
      style={{
        position: "relative",
        display: "inline-flex",
        alignItems: "flex-start",
        height: "1em",
        lineHeight: "1em",
        fontVariantNumeric: "tabular-nums",
        fontFeatureSettings: '"tnum"',
        whiteSpace: "nowrap",
        ...style,
      }}
    >
      <span aria-hidden="true" key={`in${gen}`} ref={fadeIn} style={{ display: "inline-flex", opacity: fading ? 0 : undefined }}>
        <Glyphs text={text} direction={direction.current} reduced={reduced} roll />
      </span>
      {fading && (
        <span aria-hidden="true" key={`out${gen}`} ref={fadeOut} className="odo-out" style={{ position: "absolute", inset: 0, display: "inline-flex" }}>
          <Glyphs text={outgoing.current!} direction={direction.current} reduced roll={false} />
        </span>
      )}
    </span>
  );
}

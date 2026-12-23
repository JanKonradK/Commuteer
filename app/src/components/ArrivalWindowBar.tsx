import { clock } from "../lib/predict";

/**
 * Reusable animated arrival window (#264, #294): p10–p90 band via GPU `translateX() scaleX()`,
 * median dot via GPU `translateX()`, and white timetable tick.
 */
export function ArrivalWindowBar({
  lo,
  mid,
  hi,
  scheduledS,
}: {
  lo: number;
  mid: number;
  hi: number;
  scheduledS: number;
}) {
  const min = Math.min(lo, 0) - 2;
  const max = Math.max(hi, 0) + 2;
  const span = Math.max(1, max - min);
  const frac = (d: number) => Math.max(0, Math.min(1, (d - min) / span));
  const loF = frac(lo);
  const hiF = frac(hi);
  const midF = frac(mid);
  const tickF = frac(0);
  const at = (d: number) => clock(scheduledS + d * 60);
  return (
    <div
      className="window"
      role="img"
      aria-label={`Likely arrival ${at(lo)} to ${at(hi)}; timetable ${clock(scheduledS)}`}
    >
      <div
        className="band"
        style={{ transform: `translateX(${(loF * 100).toFixed(2)}%) scaleX(${Math.max(0.01, hiF - loF).toFixed(4)})` }}
      />
      <div className="tick" style={{ left: `${(tickF * 100).toFixed(2)}%` }} />
      <div className="dot-track" style={{ transform: `translateX(${(midF * 100).toFixed(2)}%)` }}>
        <div className="dot" />
      </div>
    </div>
  );
}

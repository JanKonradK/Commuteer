// One departure, two lines: when it leaves and arrives, then what it is and when it will
// really get there. Tapping opens the detail (likely arrival range, buttons).

import { type ReactNode, useState } from "react";
import { Icon } from "../icons";
import { Collapse } from "./Collapse";
import { fmtCountdown, shownLength } from "../lib/format";
import { clock } from "../lib/predict";
import { Time } from "../ui";

export interface DepartureRowProps {
  departS: number;
  arriveS: number;
  scheduledDepartS?: number;
  scheduledArriveS?: number;
  /** Shows the countdown; leave out when the times are old or the trip is cancelled. */
  nowS?: number;
  live?: boolean;
  gone?: boolean;
  label?: string;
  badge?: ReactNode;
  to?: string;
  /** Short status at the end of line two, e.g. "usually 12:35–12:51". */
  status?: ReactNode;
  children?: ReactNode;
}

/** "Tomorrow", before the first row past midnight. `s` is seconds from today's midnight. */
export function DayBreak({ s, prevS = 0 }: { s: number; prevS?: number }) {
  return s >= 86_400 && prevS < 86_400 ? <li className="day-break">Tomorrow</li> : null;
}

/** Further off than this the clock time says it better ("in 17 h 48 min" does not). */
const COUNTDOWN_MAX_S = 2 * 3600;

/** The row shows how long until it leaves; otherwise how long it takes. */
export const countsDown = (departS: number, nowS: number) => departS - nowS <= COUNTDOWN_MAX_S;

export function DepartureRow(p: DepartureRowProps) {
  const [open, setOpen] = useState(false);
  const wait = p.nowS === undefined || !countsDown(p.departS, p.nowS) ? null : p.departS - p.nowS;
  // The old time goes on line two: beside the new one it would push the countdown out.
  const was = p.scheduledDepartS !== undefined && clock(p.scheduledDepartS) !== clock(p.departS) ? clock(p.scheduledDepartS) : null;
  const main = (
    <>
      <span className={`dep-times${p.live ? " live" : ""}${p.gone ? " gone" : ""}`}>
        <Time s={p.departS} className="big" />
        <span className="track" aria-hidden />
        <Time s={p.arriveS} className="big arr" />
      </span>
      {wait !== null && (
        <span className={`countdown${wait <= 600 ? " urgent" : ""}`}>
          {fmtCountdown(wait)}
        </span>
      )}
      {/* No countdown: how long it takes goes beside the times. */}
      {wait === null && !p.gone && <span className="countdown takes">{shownLength(p.departS, p.arriveS)}</span>}
      {(p.badge || p.to || p.status || was) && (
        <span className="dep-what">
          {p.badge}
          {p.to && <span className="dep-to">{p.to}</span>}
          {(was || p.status) && <span className="dep-status">{was && `was ${was}`}{was && p.status && ", "}{p.status}</span>}
        </span>
      )}
    </>
  );
  return (
    <li className={`dep${open ? " open" : ""}`} aria-label={p.label}>
      {p.children ? (
        <>
          <button type="button" className="dep-main" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            {main}
            <Icon name="chevron" size={16} />
          </button>
          <Collapse open={open}><div className="dep-more">{p.children}</div></Collapse>
        </>
      ) : (
        <div className="dep-main plain">{main}</div>
      )}
    </li>
  );
}

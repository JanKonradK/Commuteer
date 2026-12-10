// Journey steps for a planned itinerary:
//  #210 transfer cards  "Alight Athlone Stn → walk 90 m to stop B → board 466 towards Longford · 6 min spare · 92%"
//  #211 collapsible intermediate stops per leg with scheduled / live times
//  #212 tap a boarding stop → `onOpenStop` (the map opens its StopBoard)
//  #228 leg reliability badge "On time 86% (A1, this hour)" from period bands
//  #229 missed-connection fallback "If you miss it: next 466 at 18:20"

import { type ReactElement, useId, useState } from "react";
import { Icon, type IconName } from "../icons";
import type { BusPack } from "../lib/buses";
import { type BandPeriod, bandPeriod, type BusBands, chanceAtMost, delayDist } from "../lib/busOdds";
import type { PlanLeg } from "../lib/planner";
import { boardingGroupKey, fmtClock, type LegStop, legStops, type MissedFallback } from "../lib/raptor";
import { midnightOf } from "../lib/serviceClock";
import { formatDistance, type WalkStep, WalkSteps } from "./WalkSteps";

const MODE_ICON: Record<PlanLeg["kind"], IconName> = { walk: "walk", bus: "bus", train: "train", shuttle: "shuttle" };

const PERIOD_LABEL: Record<BandPeriod, string> = {
  am_peak: "morning peak",
  midday: "midday",
  pm_peak: "evening peak",
  evening: "evening",
  weekend: "weekend",
};

/** Epoch ms of a leg's scheduled departure, when its service date is known. */
export function legDepartMs(leg: PlanLeg): number | null {
  return leg.serviceDate ? midnightOf(leg.serviceDate) + leg.scheduledDepartS * 1000 : null;
}

export interface LegReliability {
  pct: number;
  label: string;
}

/**
 * Chance a bus leg runs on time (between 1 min early and 5 min late) from the period bands
 * of its route at its scheduled time (#228). Null for walks, rail and without bands.
 */
export function legReliability(bands: BusBands | null | undefined, leg: PlanLeg, nowMs = Date.now()): LegReliability | null {
  if (!bands || leg.kind !== "bus" || !leg.route) return null;
  const at = legDepartMs(leg) ?? nowMs;
  const period = bandPeriod(at);
  const leadMin = Math.max(0, (at - nowMs) / 60_000);
  const dist = delayDist(bands, { route: leg.route, leadMin, liveDelayMin: null, period });
  const p = chanceAtMost(dist, 5) - chanceAtMost(dist, -1);
  const pct = Math.round(Math.min(0.99, Math.max(0.01, p)) * 100);
  const when = Math.abs(at - nowMs) <= 3_600_000 ? "this hour" : PERIOD_LABEL[period];
  return { pct, label: `On time ${pct}% (${leg.route}, ${when})` };
}

/** Text of a transfer card between two vehicle legs and the walk (if any) between them. */
export function transferText(prev: PlanLeg, next: PlanLeg, walk: PlanLeg | null, chance?: number | null): string {
  const walkS = walk ? walk.arriveS - walk.departS : 0;
  const spareMin = Math.max(0, Math.floor((next.departS - prev.arriveS - walkS) / 60));
  const parts = [`Alight ${prev.toName}`];
  if (walk && (walk.walkM ?? 0) > 0) parts.push(`walk ${formatDistance(walk.walkM ?? 0)} to ${next.fromName}`);
  parts.push(`board ${next.label}${next.headsign ? ` towards ${next.headsign}` : ""}`);
  let text = parts.join(" → ");
  text += ` · ${spareMin} min spare`;
  if (chance !== null && chance !== undefined) text += ` · ${Math.round(chance * 100)}%`;
  return text;
}

export interface JourneyStepsProps {
  legs: PlanLeg[];
  pack?: BusPack | null;
  bands?: BusBands | null;
  /** Catch chance per connection, in order (planner `transferChances`). */
  transferChances?: number[];
  fallback?: MissedFallback;
  /** Tap a boarding stop (#212): the group key resolves to a StopBoard. */
  onOpenStop?: (leg: PlanLeg, groupKey: string | null) => void;
  /** Override intermediate stops (tests, live data); defaults to the pack's schedule. */
  stopsForLeg?: (leg: PlanLeg) => LegStop[];
  /** Turn-by-turn steps for a walk leg (index into `legs`), when routed. */
  walkStepsFor?: (leg: PlanLeg, index: number) => WalkStep[] | undefined;
  now?: number;
}

function Stops({ leg, stops }: { leg: PlanLeg; stops: LegStop[] }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!stops.length) return null;
  const n = stops.length;
  return (
    <div className="leg-stops">
      <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)} className="link">
        {n} {n === 1 ? "stop" : "stops"}
        <span aria-hidden="true" style={{ display: "inline-flex", transform: open ? "rotate(180deg)" : undefined }}>
          <Icon name="chevron" size={16} />
        </span>
      </button>
      {open && (
        <ol id={id} aria-label={`Stops on ${leg.label}`} style={{ listStyle: "none", margin: "4px 0 0", padding: 0 }}>
          {stops.map((s, i) => (
            <li key={`${s.stopIndex}-${i}`} style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <span>{s.name}</span>
              <span style={{ fontVariantNumeric: "tabular-nums" }}>
                {s.liveS !== null && s.liveS !== s.schedS ? (
                  <>
                    <s aria-label={`scheduled ${fmtClock(s.schedS)}`}>{fmtClock(s.schedS)}</s> <span aria-label={`live ${fmtClock(s.liveS)}`}>{fmtClock(s.liveS)}</span>
                  </>
                ) : (
                  fmtClock(s.schedS)
                )}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export function JourneySteps({ legs, pack, bands, transferChances = [], fallback, onOpenStop, stopsForLeg, walkStepsFor, now }: JourneyStepsProps) {
  const nowMs = now ?? Date.now();
  const transitIdx = legs.flatMap((l, i) => (l.kind === "walk" ? [] : [i]));
  const items: ReactElement[] = [];

  legs.forEach((leg, i) => {
    if (leg.kind === "walk") {
      const prevT = transitIdx.filter((t) => t < i).pop();
      const nextT = transitIdx.find((t) => t > i);
      // A walk between two vehicles is shown inside the transfer card.
      if (prevT !== undefined && nextT !== undefined) return;
      const steps = walkStepsFor?.(leg, i);
      items.push(
        <li key={`w${i}`} className="step walk" data-kind="walk">
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <Icon name="walk" size={18} />
            <span>
              Walk {formatDistance(leg.walkM ?? 0)} to {leg.toName}
            </span>
            <span style={{ marginLeft: "auto", fontVariantNumeric: "tabular-nums" }}>{Math.max(1, Math.round((leg.arriveS - leg.departS) / 60))} min</span>
          </div>
          {steps && steps.length > 0 && <WalkSteps steps={steps} label={`Walking directions to ${leg.toName}`} />}
        </li>,
      );
      return;
    }

    const k = transitIdx.indexOf(i);
    if (k > 0) {
      const prev = legs[transitIdx[k - 1]];
      const between = legs.slice(transitIdx[k - 1] + 1, i).find((l) => l.kind === "walk") ?? null;
      const chance = transferChances[k - 1];
      const fb = fallback && fallback.legIndex === i ? fallback : null;
      items.push(
        <li key={`x${i}`} className="step transfer" data-kind="transfer">
          <p style={{ margin: 0 }}>{transferText(prev, leg, between, chance)}</p>
          {fb && (
            <p className="fallback" role="note" style={{ margin: "4px 0 0", color: "var(--muted)" }}>
              {fb.label}
            </p>
          )}
        </li>,
      );
    }

    const rel = legReliability(bands, leg, nowMs);
    const stops = stopsForLeg ? stopsForLeg(leg) : pack ? legStops(pack, leg) : [];
    const groupKey = pack ? boardingGroupKey(pack, leg) : null;
    items.push(
      <li key={`t${i}`} className={`step ride ${leg.kind}`} data-kind={leg.kind}>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <Icon name={MODE_ICON[leg.kind]} size={18} />
          <strong>{leg.label}</strong>
          {leg.headsign && <span>towards {leg.headsign}</span>}
          {rel && (
            <span className="badge reliability" title={rel.label} style={{ marginLeft: "auto", fontSize: "0.85em", color: "var(--muted)" }}>
              {rel.label}
            </span>
          )}
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
          {onOpenStop ? (
            <button type="button" className="link" onClick={() => onOpenStop(leg, groupKey)} aria-label={`Departures at ${leg.fromName}`}>
              {leg.fromName}
            </button>
          ) : (
            <span>{leg.fromName}</span>
          )}
          <span style={{ fontVariantNumeric: "tabular-nums" }}>{fmtClock(leg.departS)}</span>
        </div>
        <Stops leg={leg} stops={stops} />
        <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
          <span>{leg.toName}</span>
          <span style={{ fontVariantNumeric: "tabular-nums" }}>{fmtClock(leg.arriveS)}</span>
        </div>
      </li>,
    );
  });

  return (
    <ol className="journey-steps" aria-label="Journey steps" style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 10 }}>
      {items}
    </ol>
  );
}

export default JourneySteps;

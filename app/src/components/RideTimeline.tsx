// Ride timeline (#163) and thumb-zone ride sheet (#164). A vertical rail with a position node
// gliding between stops, stop rows with Odometer ETAs and line icons (no emoji). The p10–p90
// bar + confidence dot appear only on the alight stop and stops with live links (#161); link
// pills show live delay + catch % (#165). The delay trend sparkline + "Gaining/Losing" (#162),
// alert rules (#168), the "Alerts only while the app is open" banner (#169) and live regions
// (#191: polite next stop throttled to 30 s, assertive only for alerts).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon, type IconName } from "../icons";
import { SpringValue } from "../motion/spring";
import { useReducedMotion } from "../motion/useReducedMotion";
import { ALERTS_ONLY_OPEN } from "../lib/rideAlerts";
import type { AlertRule } from "../state/rideStore";
import { Odometer } from "./Odometer";
import { SegmentedControl } from "./SegmentedControl";
import { Sparkline } from "./Sparkline";

export const ROW_H = 56;
export const TARGET_MIN_PX = 56;
export const POLITE_THROTTLE_MS = 30_000;

export interface LinkPill {
  id: string;
  kind: "bus" | "train" | "shuttle";
  label: string;
  delayMin: number;
  /** 0–1. */
  catchChance: number;
  onOpen?: () => void;
}

export interface TimelineStop {
  seq: number;
  name: string;
  etaMs: number;
  p10Ms?: number;
  p90Ms?: number;
  confidence?: "high" | "medium" | "low";
  passed?: boolean;
  links?: readonly LinkPill[];
}

export interface RideTimelineProps {
  stops: readonly TimelineStop[];
  alightSeq: number;
  /** Fractional row index of the bus, e.g. 2.4 = 40% from row 2 to row 3. */
  position: number;
  delayTrend?: readonly number[];
  trendLabel?: string | null;
  offline?: boolean;
  alertRule: AlertRule;
  onAlertRuleChange: (patch: Partial<AlertRule>) => void;
  onEndRide: () => void;
  /** #169: notifications denied or the FGS could not start. */
  fgsUnavailable?: boolean;
  /** The current alert, announced assertively. */
  alert?: { title: string; body?: string } | null;
  /** Start expanded (full timeline) instead of the collapsed summary. */
  defaultExpanded?: boolean;
  nowMs?: number;
}

const fmtTime = (ms: number) =>
  new Date(ms).toLocaleTimeString("en-IE", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Europe/Dublin" });

const minsUntil = (ms: number, now: number) => Math.max(0, Math.round((ms - now) / 60_000));

const KIND_ICON: Record<LinkPill["kind"], IconName> = { bus: "bus", train: "train", shuttle: "shuttle" };

/** Rows that show the p10–p90 band (#161): the alight stop and stops with live links. */
export function showsBand(stop: TimelineStop, alightSeq: number): boolean {
  return stop.seq === alightSeq || (stop.links?.length ?? 0) > 0;
}

/**
 * #191: the polite live-region text, changed at most every 30 s. The first value is
 * announced at once; later changes wait out the remainder of the window.
 */
export function useThrottledAnnouncement(text: string, intervalMs = POLITE_THROTTLE_MS): string {
  const [shown, setShown] = useState(text);
  const lastAt = useRef<number>(Date.now());
  useEffect(() => {
    if (text === shown) return;
    const wait = lastAt.current + intervalMs - Date.now();
    const commit = () => {
      lastAt.current = Date.now();
      setShown(text);
    };
    if (wait <= 0) {
      commit();
      return;
    }
    const t = setTimeout(commit, wait);
    return () => clearTimeout(t);
  }, [text, shown, intervalMs]);
  return shown;
}

type RuleValue = "1" | "2" | "3" | "alight";
const RULE_OPTIONS = [
  { value: "1", label: "1 stop" },
  { value: "2", label: "2 stops" },
  { value: "3", label: "3 stops" },
  { value: "alight", label: "At stop" },
] as const satisfies readonly { value: RuleValue; label: string }[];

export function AlertRuleSelector({ rule, onChange }: { rule: AlertRule; onChange: (patch: Partial<AlertRule>) => void }) {
  const value: RuleValue = rule.kind === "at_alight" ? "alight" : (String(rule.stopsBefore) as RuleValue);
  const toggle = (key: "haptic" | "sound" | "notification", label: string) => (
    <label className="ride-toggle" style={{ display: "inline-flex", alignItems: "center", gap: 6, minHeight: TARGET_MIN_PX }}>
      <input type="checkbox" checked={rule[key]} onChange={(e) => onChange({ [key]: e.target.checked })} />
      {label}
    </label>
  );
  return (
    <div className="ride-alert-rule">
      <SegmentedControl<RuleValue>
        label="Alert me"
        options={RULE_OPTIONS}
        value={value}
        onChange={(v) => onChange(v === "alight" ? { kind: "at_alight" } : { kind: "stops_before", stopsBefore: Number(v) as 1 | 2 | 3 })}
      />
      <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
        {toggle("haptic", "Vibrate")}
        {toggle("sound", "Sound")}
        {toggle("notification", "Notification")}
      </div>
    </div>
  );
}

function Band({ stop, now }: { stop: TimelineStop; now: number }) {
  if (stop.p10Ms == null || stop.p90Ms == null) return null;
  const lo = minsUntil(stop.p10Ms, now);
  const hi = minsUntil(stop.p90Ms, now);
  const mid = minsUntil(stop.etaMs, now);
  const span = Math.max(1, hi - lo);
  const dotPct = Math.min(100, Math.max(0, ((mid - lo) / span) * 100));
  return (
    <span className="ride-band" role="img" aria-label={`Likely ${lo} to ${hi} min, ${stop.confidence ?? "medium"} confidence`} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
      <span style={{ position: "relative", display: "inline-block", width: 56, height: 4, borderRadius: 2, background: "rgb(255 255 255 / .18)" }}>
        <span
          className={`ride-conf ride-conf-${stop.confidence ?? "medium"}`}
          style={{ position: "absolute", top: -2, left: `calc(${dotPct}% - 4px)`, width: 8, height: 8, borderRadius: 4, background: "currentColor" }}
        />
      </span>
      <span className="ride-band-text" style={{ opacity: 0.72, fontSize: 12 }}>
        {lo}–{hi} min
      </span>
    </span>
  );
}

function LinkPills({ links }: { links: readonly LinkPill[] }) {
  return (
    <span className="ride-links" style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
      {links.map((l) => (
        <button
          key={l.id}
          type="button"
          className="ride-link-pill"
          data-tone={l.catchChance >= 0.8 ? "good" : l.catchChance >= 0.5 ? "warn" : "bad"}
          onClick={l.onOpen}
          aria-label={`${l.label}, ${l.delayMin > 0 ? `${l.delayMin} min late` : l.delayMin < 0 ? `${-l.delayMin} min early` : "on time"}, ${Math.round(l.catchChance * 100)}% catch`}
          style={{ display: "inline-flex", alignItems: "center", gap: 4, minHeight: 32, padding: "0 10px", borderRadius: 999 }}
        >
          <Icon name={KIND_ICON[l.kind]} size={14} />
          {l.label}
          <span>{l.delayMin > 0 ? `+${l.delayMin}` : l.delayMin}′</span>
          <span>{Math.round(l.catchChance * 100)}%</span>
        </button>
      ))}
    </span>
  );
}

function Rail({ position, count }: { position: number; count: number }) {
  const reduced = useReducedMotion();
  const node = useRef<HTMLSpanElement>(null);
  const spring = useRef<SpringValue | null>(null);
  const y = Math.max(0, Math.min(count - 1, position)) * ROW_H + ROW_H / 2;
  useLayoutEffect(() => {
    const el = node.current;
    if (!el) return;
    if (!spring.current) {
      spring.current = new SpringValue(y, "gentle", (x) => (el.style.transform = `translateY(${x.toFixed(1)}px)`));
      spring.current.jump(y);
      return;
    }
    if (reduced) spring.current.jump(y);
    else spring.current.to(y);
  }, [y, reduced]);
  useLayoutEffect(() => () => spring.current?.stop(), []);
  return (
    <span aria-hidden="true" className="ride-rail" style={{ position: "absolute", left: 18, top: 0, bottom: 0, width: 2, background: "rgb(255 255 255 / .18)" }}>
      <span
        ref={node}
        className="ride-node"
        data-y={y}
        style={{ position: "absolute", left: -6, top: -7, width: 14, height: 14, borderRadius: 7, background: "var(--orchid, #C77DFF)", boxShadow: "0 0 0 3px rgb(199 125 255 / .25)" }}
      />
    </span>
  );
}

export function RideTimeline(props: RideTimelineProps) {
  const now = props.nowMs ?? Date.now();
  const [expanded, setExpanded] = useState(!!props.defaultExpanded);
  const alightIdx = props.stops.findIndex((s) => s.seq === props.alightSeq);
  const nextIdx = props.stops.findIndex((s) => !s.passed);
  const next = nextIdx >= 0 ? props.stops[nextIdx] : null;
  const alight = alightIdx >= 0 ? props.stops[alightIdx] : null;
  const stopsToAlight = alightIdx >= 0 && nextIdx >= 0 ? Math.max(0, alightIdx - nextIdx) : 0;
  const politeText = next ? `Next stop ${next.name}` : "";
  const announced = useThrottledAnnouncement(politeText);
  const visible = expanded ? props.stops : [];

  return (
    <section className="ride-timeline" aria-label="Ride">
      <div className="sr-only" aria-live="polite" data-testid="ride-polite" style={srOnly}>
        {announced}
      </div>
      <div className="sr-only" aria-live="assertive" role="alert" data-testid="ride-assertive" style={srOnly}>
        {props.alert ? `${props.alert.title}${props.alert.body ? `. ${props.alert.body}` : ""}` : ""}
      </div>

      {props.fgsUnavailable && (
        <p className="ride-banner" role="note" style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <Icon name="alert" size={16} />
          {ALERTS_ONLY_OPEN}
        </p>
      )}

      {expanded && (
        <ol className="ride-stops" style={{ position: "relative", listStyle: "none", margin: 0, padding: 0 }}>
          <Rail position={props.position} count={visible.length} />
          {visible.map((s) => {
            const isAlight = s.seq === props.alightSeq;
            return (
              <li
                key={s.seq}
                className={["ride-stop", s.passed && "is-passed", isAlight && "is-alight"].filter(Boolean).join(" ")}
                data-seq={s.seq}
                aria-current={next?.seq === s.seq ? "step" : undefined}
                style={{ display: "flex", flexDirection: "column", justifyContent: "center", minHeight: ROW_H, paddingLeft: 40, opacity: s.passed ? 0.5 : 1 }}
              >
                <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <Icon name={isAlight ? "pin" : "next"} size={16} />
                  <span style={{ flex: 1 }}>{s.name}</span>
                  {!s.passed && (
                    <span className="ride-eta" aria-label={`${minsUntil(s.etaMs, now)} min, ${fmtTime(s.etaMs)}`}>
                      <Odometer value={minsUntil(s.etaMs, now)} /> min
                    </span>
                  )}
                </span>
                {!s.passed && showsBand(s, props.alightSeq) && <Band stop={s} now={now} />}
                {s.links && s.links.length > 0 && <LinkPills links={s.links} />}
              </li>
            );
          })}
        </ol>
      )}

      {/* #164: the collapsed sheet — everything the rider needs within thumb reach. */}
      <div className="ride-summary" data-testid="ride-summary" style={{ display: "grid", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <Icon name="bus" />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="ride-next">{next ? next.name : "Arrived"}</div>
            {alight && (
              <div className="ride-to-alight" style={{ opacity: 0.72, fontSize: 13 }}>
                <Odometer value={stopsToAlight} /> {stopsToAlight === 1 ? "stop" : "stops"} to {alight.name} · {fmtTime(alight.etaMs)}
                {props.offline && <span> · Offline estimate</span>}
              </div>
            )}
          </div>
          {props.delayTrend && props.delayTrend.length > 1 && (
            <span style={{ display: "grid", justifyItems: "end" }}>
              <Sparkline values={props.delayTrend} label="Delay trend" format={(v) => `${Math.round(v)} min`} />
              {props.trendLabel && <span style={{ fontSize: 12 }}>{props.trendLabel}</span>}
            </span>
          )}
        </div>
        <AlertRuleSelector rule={props.alertRule} onChange={props.onAlertRuleChange} />
        <div style={{ display: "flex", gap: 8 }}>
          <button
            type="button"
            className="ride-expand"
            aria-expanded={expanded}
            onClick={() => setExpanded((e) => !e)}
            style={{ flex: 1, minHeight: TARGET_MIN_PX, minWidth: TARGET_MIN_PX }}
          >
            <Icon name="expand" size={16} /> {expanded ? "Hide stops" : "All stops"}
          </button>
          <button type="button" className="ride-end" onClick={props.onEndRide} style={{ flex: 1, minHeight: TARGET_MIN_PX, minWidth: TARGET_MIN_PX }}>
            <Icon name="close" size={16} /> End ride
          </button>
        </div>
      </div>
    </section>
  );
}

const srOnly = {
  position: "absolute",
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: "hidden",
  clip: "rect(0 0 0 0)",
  whiteSpace: "nowrap",
  border: 0,
} as const;

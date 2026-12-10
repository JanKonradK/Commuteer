// Live Island (#242–#245): a floating pill under the status bar that carries the one live thing
// that matters right now. Compact (36 px: route badge + Ring countdown + Odometer) ↔ expanded
// (speed, delay sparkline, next stop, ±radius; max 92 vw) on the `gentle` spring, with the
// content cross-fading at 40% progress. Exactly one state at a time:
//   alert > catches > riding > prompt > countdown > hidden
// (`catches` is a 600 ms good flash that interrupts riding, never an alert). On the map it sits
// below the search capsule (#244) and shrinks to a 14 px right-edge pill while the map pans,
// restoring 600 ms after it stops (instantly under reduced motion) (#245). Behind flag `island`.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "../icons";
import { useFlag } from "../lib/flags";
import { animate } from "../motion/spring";
import { useReducedMotion } from "../motion/useReducedMotion";
import { Odometer } from "./Odometer";
import { Ring } from "./Ring";
import { Sparkline } from "./Sparkline";

export type IslandState = "hidden" | "prompt" | "countdown" | "riding" | "alert" | "catches";

export const COMPACT_H = 36;
export const EXPANDED_H = 104;
export const EDGE_W = 14;
export const RESTORE_DELAY_MS = 600;
export const CATCH_FLASH_MS = 600;
export const CROSSFADE_AT = 0.4;

export interface IslandRide {
  route: string;
  nextStop: string;
  stopsAway: number;
  etaMin: number;
  /** Minutes the countdown ring spans (default 30). */
  windowMin?: number;
  speedKmh?: number | null;
  delayTrend?: readonly number[];
  trendLabel?: string | null;
  radiusM?: number | null;
  offline?: boolean;
}

export interface IslandPrompt {
  tripId: string;
  route: string;
  dest: string;
  /** #156: offering the opposite-direction trip. */
  reversed?: boolean;
  onAccept: () => void;
  onDismiss: () => void;
}

export interface IslandCountdown {
  route: string;
  minutes: number;
  windowMin?: number;
  label?: string;
}

export interface IslandAlert {
  title: string;
  body?: string;
  tone?: "warn" | "bad";
}

export interface LiveIslandProps {
  ride?: IslandRide | null;
  prompt?: IslandPrompt | null;
  countdown?: IslandCountdown | null;
  alert?: IslandAlert | null;
  /** Bumped (e.g. a timestamp) when a connection is confirmed caught; flashes 600 ms. */
  catches?: { label: string; at: number } | null;
  /** On the map tab: sits below the search capsule (#244). */
  onMap?: boolean;
  /** The map is being panned (#245). */
  mapMoving?: boolean;
  /** Bypass the `island` flag (tests, Settings preview). */
  force?: boolean;
}

/** The single visible state, by strict priority. */
export function islandState(p: Pick<LiveIslandProps, "ride" | "prompt" | "countdown" | "alert">, catching = false): IslandState {
  if (p.alert) return "alert";
  if (catching) return "catches";
  if (p.ride) return "riding";
  if (p.prompt) return "prompt";
  if (p.countdown) return "countdown";
  return "hidden";
}

export function promptText(p: Pick<IslandPrompt, "route" | "dest" | "reversed">): string {
  return p.reversed ? `Other way? On the ${p.route} to ${p.dest}? Tap to ride` : `On the ${p.route} to ${p.dest}? Tap to ride`;
}

const CSS = `
.live-island{position:fixed;left:50%;transform:translateX(-50%);z-index:var(--z-island,45);box-sizing:border-box;
  display:flex;align-items:center;gap:8px;padding:0 10px;border-radius:999px;overflow:hidden;cursor:pointer;
  background:var(--charcoal,#121219);color:var(--text,#fff);box-shadow:0 6px 24px rgb(0 0 0 / .35);max-width:92vw;
  border:1px solid rgb(255 255 255 / .08);font:inherit;text-align:left}
.live-island[data-edge="true"]{left:auto;right:0;transform:none;padding:0;border-radius:8px 0 0 8px}
.live-island .island-badge{display:inline-grid;place-items:center;min-width:28px;height:22px;padding:0 6px;border-radius:6px;
  font-weight:700;font-size:13px;background:var(--route-a1,#38D6F5);color:#0B0B10}
.live-island .island-body{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1}
.live-island .island-row{display:flex;align-items:center;gap:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.live-island .island-muted{opacity:.72;font-size:12px}
.live-island[data-state="alert"] .ring{animation:island-breathe 1.6s ease-in-out infinite;color:var(--warn,#F0A83C)}
.live-island[data-state="alert"][data-tone="bad"] .ring{color:var(--bad,#FF5A48)}
.live-island[data-state="catches"]{animation:island-flash .6s ease-out 1;color:var(--good,#46C795)}
.live-island .island-x{background:none;border:0;color:inherit;padding:6px;margin-right:-4px;cursor:pointer}
@keyframes island-breathe{0%,100%{transform:scale(1);opacity:1}50%{transform:scale(1.12);opacity:.7}}
@keyframes island-flash{0%{box-shadow:0 0 0 0 var(--good,#46C795)}100%{box-shadow:0 0 0 12px transparent}}
@media (prefers-reduced-motion:reduce){.live-island .ring,.live-island{animation:none!important}}
html.lowfx .live-island .ring,html.lowfx .live-island{animation:none!important}
`;

function useCatchFlash(catches: LiveIslandProps["catches"]): boolean {
  const [on, setOn] = useState(false);
  const at = catches?.at;
  useEffect(() => {
    if (at == null) return;
    setOn(true);
    const t = setTimeout(() => setOn(false), CATCH_FLASH_MS);
    return () => clearTimeout(t);
  }, [at]);
  return on;
}

/** #245: minimised while panning; restores 600 ms after the pan ends (instantly when reduced). */
export function useEdgePill(mapMoving: boolean, reduced: boolean): [boolean, () => void] {
  const [edge, setEdge] = useState(mapMoving);
  useEffect(() => {
    if (mapMoving) {
      setEdge(true);
      return;
    }
    if (reduced) {
      setEdge(false);
      return;
    }
    const t = setTimeout(() => setEdge(false), RESTORE_DELAY_MS);
    return () => clearTimeout(t);
  }, [mapMoving, reduced]);
  return [edge, () => setEdge(false)];
}

const countdownText = (min: number) => (min <= 0 ? "Due" : `${Math.round(min)}`);

export function LiveIsland(props: LiveIslandProps) {
  const enabled = useFlag("island");
  const reduced = useReducedMotion();
  const catching = useCatchFlash(props.catches);
  const state = islandState(props, catching);
  const [expanded, setExpanded] = useState(false);
  const [edge, restore] = useEdgePill(!!props.mapMoving, reduced);
  const el = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const progress = useRef(0);
  const canExpand = state === "riding" || state === "countdown";
  const isExpanded = expanded && canExpand && !edge;

  // Size spring: width/height interpolate compact → expanded, content fades in from 40%.
  useLayoutEffect(() => {
    const node = el.current;
    if (!node) return;
    const apply = (t: number) => {
      progress.current = t;
      if (edge) {
        node.style.width = `${EDGE_W}px`;
        node.style.height = "48px";
        return;
      }
      node.style.height = `${COMPACT_H + (EXPANDED_H - COMPACT_H) * t}px`;
      node.style.width = t <= 0 ? "" : `calc(min(92vw, 360px) * ${Math.max(0.5, t).toFixed(3)})`;
      if (content.current) content.current.style.opacity = String(t <= 0 || t >= 1 ? 1 : Math.max(0, (t - CROSSFADE_AT) / (1 - CROSSFADE_AT)));
    };
    const target = isExpanded ? 1 : 0;
    if (reduced || edge) {
      apply(target);
      return;
    }
    return animate(progress.current, target, "gentle", (x) => apply(Math.min(1, Math.max(0, x))));
  }, [isExpanded, edge, reduced, state]);

  if ((!enabled && !props.force) || state === "hidden") return null;

  const top = props.onMap ? "calc(var(--sat) + 8px + var(--search-capsule-h, 56px))" : "calc(var(--sat) + 8px)";
  const ride = props.ride;
  const onClick = () => {
    if (edge) return restore();
    if (state === "prompt") return props.prompt?.onAccept();
    if (canExpand) setExpanded((e) => !e);
  };

  let body: ReactNode = null;
  let label = "";
  if (state === "alert" && props.alert) {
    label = props.alert.title;
    body = (
      <>
        <Ring value={100} size={24} strokeWidth={3} label="Alert" valueText={props.alert.title} color="currentColor">
          <Icon name="bell" size={12} />
        </Ring>
        <div className="island-body">
          <span className="island-row" style={{ fontWeight: 700 }}>{props.alert.title}</span>
          {props.alert.body && <span className="island-row island-muted">{props.alert.body}</span>}
        </div>
      </>
    );
  } else if (state === "catches" && props.catches) {
    label = props.catches.label;
    body = (
      <>
        <Icon name="target" size={18} />
        <span className="island-row">{props.catches.label}</span>
      </>
    );
  } else if (state === "riding" && ride) {
    label = `${ride.route} to ${ride.nextStop}, ${countdownText(ride.etaMin)} min`;
    const ringPct = (Math.max(0, ride.etaMin) / (ride.windowMin ?? 30)) * 100;
    const compact = (
      <div className="island-row">
        <span className="island-badge">{ride.route}</span>
        <Ring value={ringPct} size={24} strokeWidth={3} label="Time to stop" valueText={`${Math.round(ride.etaMin)} minutes`} />
        <Odometer value={countdownText(ride.etaMin)} />
        <span className="island-muted">min</span>
        {ride.offline && <span className="island-muted">Offline estimate</span>}
      </div>
    );
    body = isExpanded ? (
      <div className="island-body" data-testid="island-expanded">
        {compact}
        <div className="island-row">
          <Icon name="pin" size={14} />
          <span>{ride.nextStop}</span>
          <span className="island-muted">
            {ride.stopsAway} {ride.stopsAway === 1 ? "stop" : "stops"}
          </span>
        </div>
        <div className="island-row island-muted">
          {ride.speedKmh != null && <span>{Math.round(ride.speedKmh)} km/h</span>}
          {ride.delayTrend && ride.delayTrend.length > 1 && <Sparkline values={ride.delayTrend} label="Delay trend" format={(v) => `${Math.round(v)} min`} />}
          {ride.trendLabel && <span>{ride.trendLabel}</span>}
          {ride.radiusM != null && <span>±{Math.round(ride.radiusM)} m</span>}
        </div>
      </div>
    ) : (
      compact
    );
  } else if (state === "prompt" && props.prompt) {
    const p = props.prompt;
    label = promptText(p);
    body = (
      <>
        <span className="island-badge">{p.route}</span>
        <span className="island-row" style={{ flex: 1 }}>{promptText(p)}</span>
        <button
          type="button"
          className="island-x"
          aria-label="Not on this bus"
          onClick={(e) => {
            e.stopPropagation();
            p.onDismiss();
          }}
        >
          <Icon name="close" size={14} />
        </button>
      </>
    );
  } else if (state === "countdown" && props.countdown) {
    const c = props.countdown;
    label = `${c.route} ${c.label ?? "leaves"} in ${countdownText(c.minutes)} min`;
    body = (
      <div className={isExpanded ? "island-body" : "island-row"} data-testid={isExpanded ? "island-expanded" : undefined}>
        <div className="island-row">
          <span className="island-badge">{c.route}</span>
          <Ring value={(Math.max(0, c.minutes) / (c.windowMin ?? 30)) * 100} size={24} strokeWidth={3} label="Countdown" valueText={`${Math.round(c.minutes)} minutes`} />
          <Odometer value={countdownText(c.minutes)} />
          <span className="island-muted">min</span>
        </div>
        {isExpanded && <span className="island-row island-muted">{c.label ?? "Leaves"} in {Math.round(c.minutes)} min</span>}
      </div>
    );
  }

  return (
    <>
      <style>{CSS}</style>
      <div
        ref={el}
        className="live-island"
        role={state === "prompt" ? "button" : "status"}
        tabIndex={0}
        aria-label={edge ? `Show live island: ${label}` : label}
        aria-expanded={canExpand ? isExpanded : undefined}
        data-state={state}
        data-tone={props.alert?.tone ?? "warn"}
        data-expanded={isExpanded}
        data-edge={edge}
        data-reduced={reduced}
        style={{ top, height: edge ? 48 : COMPACT_H }}
        onClick={onClick}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onClick();
          }
        }}
      >
        {!edge && (
          <div ref={content} style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
            {body}
          </div>
        )}
      </div>
    </>
  );
}

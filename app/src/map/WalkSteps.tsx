// Turn-by-turn walking (#209): OSRM `steps=true` maneuvers as "Left onto Church St · 120 m"
// with a maneuver icon. `parseOsrmSteps` turns a routed-foot response into `WalkStep`s.

import { Icon, type IconName } from "../icons";

export type ManeuverKind =
  | "depart"
  | "arrive"
  | "left"
  | "right"
  | "slight-left"
  | "slight-right"
  | "sharp-left"
  | "sharp-right"
  | "straight"
  | "uturn"
  | "roundabout";

export interface WalkStep {
  maneuver: ManeuverKind;
  street: string;
  distanceM: number;
  durationS: number;
  instruction: string;
  /** Roundabout exit number, when given. */
  exit?: number;
}

interface OsrmStep {
  distance?: number;
  duration?: number;
  name?: string;
  maneuver?: { type?: string; modifier?: string; exit?: number };
}

interface OsrmResponse {
  routes?: { legs?: { steps?: OsrmStep[] }[] }[];
}

function kindOf(type: string, modifier: string | undefined): ManeuverKind {
  if (type === "depart") return "depart";
  if (type === "arrive") return "arrive";
  if (type === "roundabout" || type === "rotary" || type === "exit roundabout" || type === "exit rotary") return "roundabout";
  switch (modifier) {
    case "left":
      return "left";
    case "right":
      return "right";
    case "slight left":
      return "slight-left";
    case "slight right":
      return "slight-right";
    case "sharp left":
      return "sharp-left";
    case "sharp right":
      return "sharp-right";
    case "uturn":
      return "uturn";
    default:
      return "straight";
  }
}

const TURN_WORD: Partial<Record<ManeuverKind, string>> = {
  left: "Left",
  right: "Right",
  "slight-left": "Slight left",
  "slight-right": "Slight right",
  "sharp-left": "Sharp left",
  "sharp-right": "Sharp right",
};

/** Human instruction for a maneuver, e.g. "Left onto Church St". */
export function instructionFor(kind: ManeuverKind, street: string, exit?: number): string {
  const onto = street ? ` onto ${street}` : "";
  switch (kind) {
    case "depart":
      return street ? `Start on ${street}` : "Start walking";
    case "arrive":
      return "Arrive at your destination";
    case "straight":
      return street ? `Continue onto ${street}` : "Continue straight";
    case "uturn":
      return street ? `Turn around on ${street}` : "Turn around";
    case "roundabout":
      return `At the roundabout, take exit ${exit ?? 1}${onto}`;
    default:
      return `${TURN_WORD[kind]}${onto}`;
  }
}

/** Steps from an OSRM route response (first route, all legs). Empty when it has none. */
export function parseOsrmSteps(json: unknown): WalkStep[] {
  const legs = (json as OsrmResponse)?.routes?.[0]?.legs ?? [];
  const out: WalkStep[] = [];
  for (const leg of legs) {
    for (const s of leg.steps ?? []) {
      const type = s.maneuver?.type ?? "turn";
      const kind = kindOf(type, s.maneuver?.modifier);
      const street = (s.name ?? "").trim();
      const exit = s.maneuver?.exit;
      out.push({
        maneuver: kind,
        street,
        distanceM: Math.max(0, s.distance ?? 0),
        durationS: Math.max(0, s.duration ?? 0),
        instruction: instructionFor(kind, street, exit),
        ...(exit !== undefined ? { exit } : {}),
      });
    }
  }
  return out;
}

/** "120 m", "1.2 km". */
export function formatDistance(m: number): string {
  if (m >= 1000) return `${(m / 1000).toFixed(1)} km`;
  return `${Math.max(0, Math.round(m / 10) * 10)} m`;
}

/** Icon and rotation for a maneuver (the "next" chevron points right at 0 deg). */
export function maneuverIcon(kind: ManeuverKind): { name: IconName; rotate: number } {
  switch (kind) {
    case "depart":
      return { name: "walk", rotate: 0 };
    case "arrive":
      return { name: "pin", rotate: 0 };
    case "left":
      return { name: "next", rotate: 180 };
    case "sharp-left":
      return { name: "next", rotate: 150 };
    case "slight-left":
      return { name: "next", rotate: -135 };
    case "right":
      return { name: "next", rotate: 0 };
    case "sharp-right":
      return { name: "next", rotate: 30 };
    case "slight-right":
      return { name: "next", rotate: -45 };
    case "uturn":
      return { name: "refresh", rotate: 0 };
    case "roundabout":
      return { name: "refresh", rotate: 90 };
    default:
      return { name: "next", rotate: -90 };
  }
}

export interface WalkStepsProps {
  steps: WalkStep[];
  /** Accessible name of the list. */
  label?: string;
}

export function WalkSteps({ steps, label = "Walking directions" }: WalkStepsProps) {
  if (!steps.length) return null;
  return (
    <ol className="walk-steps" aria-label={label} style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}>
      {steps.map((s, i) => {
        const icon = maneuverIcon(s.maneuver);
        const showDist = s.maneuver !== "arrive" && s.distanceM > 0;
        return (
          <li key={i} data-maneuver={s.maneuver} style={{ display: "flex", gap: 10, alignItems: "center" }}>
            <span aria-hidden="true" style={{ display: "inline-flex", transform: icon.rotate ? `rotate(${icon.rotate}deg)` : undefined, color: "var(--muted)" }}>
              <Icon name={icon.name} size={18} />
            </span>
            <span>
              {s.instruction}
              {showDist && <span style={{ color: "var(--muted)" }}> · {formatDistance(s.distanceM)}</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export default WalkSteps;

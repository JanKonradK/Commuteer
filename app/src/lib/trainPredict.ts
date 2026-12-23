// Train prediction service (#041): one place that turns a train code into "does it reach
// my station, and when?" for the planner, the co-pilot and the train inspector.
// Movements come from the shared, de-duplicated cache (#037); the model is lazy (#042).

import { type DelayDist, quantilesToDist } from "./busOdds";
import { api, type BoardTrain, type Movements, type MovementStop } from "./irishRail";
import { type DelayModel, loadModel, type Quantiles } from "./model";
import { type Prediction, predictJourney } from "./predict";
import { dublinParts } from "./serviceClock";

const PASSENGER = new Set(["O", "S", "D"]);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Irish Rail's train date format for a day, e.g. "10 Dec 2026". */
export function trainDateOf(d: Date = new Date()): string {
  const { year, month, day } = dublinParts(d);
  return `${String(day).padStart(2, "0")} ${MONTHS[month - 1]} ${year}`;
}

/** Passenger calls (origin, stops, destination) in running order. */
export function passengerStops(m: Movements): MovementStop[] {
  return m.stops.filter((s) => PASSENGER.has(s.type));
}

/**
 * Does this train call at one of `toCodes` after one of `fromCodes` (#052, #062)?
 * From the movements stop list only: never from destination-name heuristics.
 */
export function movementsReach(m: Movements | null | undefined, fromCodes: string[], toCodes: string[]): boolean {
  if (!m) return false;
  const stops = passengerStops(m);
  const from = stops.findIndex((s) => fromCodes.includes(s.station));
  return from >= 0 && stops.some((s, i) => i > from && toCodes.includes(s.station));
}

/** The first passenger stop the train hasn't departed yet (its "current" position). */
function nextUndeparted(stops: MovementStop[]): number {
  const i = stops.findIndex((s) => s.depDelayMin === null && s.arrDelayMin === null);
  return i < 0 ? stops.length - 1 : i;
}

/** Latest known delay in minutes (last departed/arrived stop), else 0. */
function lastKnownDelay(stops: MovementStop[]): number {
  for (let i = stops.length - 1; i >= 0; i--) {
    const d = stops[i].depDelayMin ?? stops[i].arrDelayMin;
    if (d !== null) return d;
  }
  return 0;
}

/** A board row for a train we only know from its movements. */
function syntheticBoardRow(m: Movements, from: MovementStop): BoardTrain {
  const [origin = "", destination = ""] = m.route.split(" > ");
  const hhmm = (s: number | null) =>
    s === null ? "" : `${String(Math.floor((s % 86_400) / 3600)).padStart(2, "0")}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}`;
  const late = Math.round(lastKnownDelay(m.stops));
  return {
    code: m.code,
    trainDate: m.trainDate,
    origin,
    destination,
    schDepart: hhmm(from.schDepS),
    expDepart: hhmm(from.schDepS === null ? null : from.schDepS + late * 60),
    lateMin: late,
    dueInMin: 0,
    lastLocation: "",
    locationType: from.type,
  };
}

export interface TrainToPrediction {
  /** The train calls at a destination code after its current position. */
  reaches: boolean;
  movements: Movements | null;
  prediction: Prediction | null;
  quantiles: Quantiles | null;
  /** Arrival delay distribution for `chanceCatch` (#043). */
  dist: DelayDist | null;
  reason?: string;
}

export interface PredictDeps {
  model?: DelayModel | null;
  board?: BoardTrain;
  /** Boarding station codes; defaults to the train's next undeparted stop. */
  fromCodes?: string[];
}

/** Movements + model + quantiles for one train to one of `toCodes`. */
export async function predictTrainTo(
  code: string,
  trainDate: string,
  toCodes: string[],
  deps: PredictDeps = {},
): Promise<TrainToPrediction> {
  const movements = await api.movements(code, trainDate).catch(() => null);
  if (!movements) return { reaches: false, movements: null, prediction: null, quantiles: null, dist: null, reason: "no movements" };
  const stops = passengerStops(movements);
  const fromCodes = deps.fromCodes ?? [stops[nextUndeparted(stops)]?.station].filter((s): s is string => !!s);
  const reaches = movementsReach(movements, fromCodes, toCodes);
  if (!reaches) return { reaches, movements, prediction: null, quantiles: null, dist: null, reason: "does not stop at your destination" };
  const model = deps.model ?? (await loadModel().catch(() => null));
  if (!model) return { reaches, movements, prediction: null, quantiles: null, dist: null, reason: "model unavailable" };
  const from = stops.find((s) => fromCodes.includes(s.station))!;
  const outcome = predictJourney(model, deps.board ?? syntheticBoardRow(movements, from), movements, fromCodes, toCodes);
  if (!outcome.ok) return { reaches, movements, prediction: null, quantiles: null, dist: null, reason: outcome.reason };
  const q = outcome.prediction.arrivalDelay;
  return { reaches, movements, prediction: outcome.prediction, quantiles: q, dist: quantilesToDist(q), reason: undefined };
}

export interface StopPrediction {
  stop: MovementStop;
  scheduledArrivalS: number;
  quantiles: Quantiles;
}

/** Predicted arrival delay at every stop still ahead of the train (for the inspector). */
export async function predictAllStops(
  code: string,
  trainDate: string = trainDateOf(),
  deps: { model?: DelayModel | null } = {},
): Promise<StopPrediction[]> {
  const movements = await api.movements(code, trainDate).catch(() => null);
  if (!movements) return [];
  const model = deps.model ?? (await loadModel().catch(() => null));
  if (!model) return [];
  const stops = passengerStops(movements);
  const start = nextUndeparted(stops);
  const next = stops[start];
  if (!next) return [];
  const board = syntheticBoardRow(movements, next);
  const out: StopPrediction[] = [];
  // The very next stop: the current delay carries (the model predicts from an undeparted stop on).
  if (next.schArrS !== null && start > 0) {
    const d = lastKnownDelay(stops);
    out.push({ stop: next, scheduledArrivalS: next.schArrS, quantiles: [d - 1, d, d + 2] });
  }
  for (let i = start + 1; i < stops.length; i++) {
    const outcome = predictJourney(model, board, movements, [next.station], [stops[i].station]);
    if (outcome.ok) {
      out.push({ stop: stops[i], scheduledArrivalS: outcome.prediction.scheduledArrivalS, quantiles: outcome.prediction.arrivalDelay });
    }
  }
  return out;
}

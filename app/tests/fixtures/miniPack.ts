// A tiny, deterministic bus pack for unit and interaction tests.
//
// 12 stops around Athlone, 4 routes:
//   A1   town loop, calls its terminus (Athlone Stn) at the start AND the end
//   A2   Monksland <-> TUS, both directions (different Athlone Stn stops per direction)
//   466  Athlone -> Ballymahon -> Longford, incl. a 23:40 -> 00:30 trip (GTFS 23:40 -> 24:30)
//   RAIL a rail stub Athlone -> Moate (operator Irish Rail)
//
// Day 0 is Monday 2026-10-26; 14 days. Times are minutes since service-day midnight.

import type { BusPack } from "../../src/lib/buses";

export const MINI_START = "2026-10-26";
export const MINI_DAYS = 14;

export const STOP = {
  athloneStnN: 0,
  athloneStnS: 1,
  goldenIsland: 2,
  churchSt: 3,
  irishtown: 4,
  tus: 5,
  monksland: 6,
  retreatRd: 7,
  moate: 8,
  ballymahon: 9,
  longford: 10,
  athloneRail: 11,
} as const;

export const ROUTE = { A1: 0, A2: 1, R466: 2, RAIL: 3 } as const;
export const SERVICE = { weekdays: 0, daily: 1, saturday: 2 } as const;

const stops: BusPack["stops"] = [
  ["MP0001", "Athlone Stn", 53.4237, -7.9442],
  ["MP0002", "Athlone Stn", 53.4235, -7.944],
  ["MP0003", "Golden Island", 53.4189, -7.9277],
  ["MP0004", "Church St", 53.4232, -7.9406],
  ["MP0005", "Irishtown", 53.4282, -7.9375],
  ["MP0006", "TUS Athlone", 53.4183, -7.9049],
  ["MP0007", "Monksland", 53.4219, -7.9768],
  ["MP0008", "Retreat Rd", 53.431, -7.929],
  ["MP0009", "Moate", 53.3964, -7.7213],
  ["MP0010", "Ballymahon", 53.5652, -7.7636],
  ["MP0011", "Longford", 53.7276, -7.7983],
  ["MP0012", "Athlone (Rail)", 53.4239, -7.9447],
];

const routes: BusPack["routes"] = [
  ["mini A1", "A1", "Bus Éireann"],
  ["mini A2", "A2", "Bus Éireann"],
  ["mini 466", "466", "Bus Éireann"],
  ["mini RAIL", "RAIL", "Irish Rail"],
];

// One char per day from MINI_START (Mon 26 Oct .. Sun 8 Nov).
const services: BusPack["services"] = ["11111001111100", "11111111111111", "00000100000010"];

type Call = BusPack["trips"][number][4][number];
type Trip = BusPack["trips"][number];

/** Calls from [stop, minutes after the trip start] pairs, dwell 0 except where noted. */
function calls(start: number, pattern: [number, number, number?][]): Call[] {
  return pattern.map(([stop, offset, dwell = 0], i) => [stop, i + 1, start + offset, start + offset + dwell]);
}

const A1_LOOP: [number, number, number?][] = [
  [STOP.athloneStnN, 0],
  [STOP.churchSt, 4],
  [STOP.irishtown, 8],
  [STOP.retreatRd, 13],
  [STOP.goldenIsland, 20, 1],
  [STOP.athloneStnN, 30], // the terminus again
];
const A2_OUT: [number, number, number?][] = [
  [STOP.monksland, 0],
  [STOP.athloneStnN, 9, 1],
  [STOP.churchSt, 13],
  [STOP.tus, 24],
];
const A2_BACK: [number, number, number?][] = [
  [STOP.tus, 0],
  [STOP.churchSt, 11],
  [STOP.athloneStnS, 15, 1],
  [STOP.monksland, 25],
];
const R466: [number, number, number?][] = [
  [STOP.athloneStnS, 0],
  [STOP.ballymahon, 30, 2],
  [STOP.longford, 50],
];
const RAIL: [number, number, number?][] = [
  [STOP.athloneRail, 0],
  [STOP.moate, 12],
];

function trips(): Trip[] {
  const out: Trip[] = [];
  // A1: every 30 min 07:00-19:30 on weekdays.
  for (let t = 7 * 60; t <= 19 * 60 + 30; t += 30) {
    out.push([`A1_${t}`, ROUTE.A1, SERVICE.weekdays, "Athlone Stn", calls(t, A1_LOOP)]);
  }
  // A2: hourly both ways 07:15-21:15, daily.
  for (let t = 7 * 60 + 15; t <= 21 * 60 + 15; t += 60) {
    out.push([`A2O_${t}`, ROUTE.A2, SERVICE.daily, "TUS Athlone", calls(t, A2_OUT)]);
    out.push([`A2B_${t}`, ROUTE.A2, SERVICE.daily, "Monksland", calls(t + 25, A2_BACK)]);
  }
  // 466: 07:40, 12:40, 17:40 daily, plus the late 23:40 that arrives 24:30.
  for (const t of [7 * 60 + 40, 12 * 60 + 40, 17 * 60 + 40, 23 * 60 + 40]) {
    out.push([`466_${t}`, ROUTE.R466, SERVICE.daily, "Longford", calls(t, R466)]);
  }
  // Saturday-only 466 at 10:10.
  out.push([`466_SAT_610`, ROUTE.R466, SERVICE.saturday, "Longford", calls(10 * 60 + 10, R466)]);
  // Rail stub: 08:05 and 18:05 weekdays.
  for (const t of [8 * 60 + 5, 18 * 60 + 5]) {
    out.push([`RAIL_${t}`, ROUTE.RAIL, SERVICE.weekdays, "Moate", calls(t, RAIL)]);
  }
  return out;
}

export const LATE_466_TRIP = "466_1420"; // GTFS 23:40 -> 24:30

export const miniPack: BusPack = {
  format: "commuteer-bus-pack/1",
  start: MINI_START,
  days: MINI_DAYS,
  stops,
  routes,
  services,
  trips: trips(),
};

export default miniPack;

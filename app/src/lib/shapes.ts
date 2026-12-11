// Route geometry (#105/#106): `bus-shapes.json` sits beside the pack and is loaded lazily
// (timetable and planner never parse it). Layout (`commuteer-bus-shapes/1`):
//   { format, tolerance_m, shapes: [[shape_id, encoded_polyline, start_m], ...] }
// A format-/2 pack trip carries `shapeIdx` (trip[5]) into `shapes`, and each call its
// `distM` (call[4]) = metres along the *full* GTFS shape; `start_m` is where the regional
// clip begins, so shape-local distance = distM - start_m.

import type { BusPack } from "./buses";
import { tripById } from "./packIndex";
import { cumulativeDistances, decodePolyline, type LatLon, projectPointToPolyline } from "./polyline";
import { getRefinedRouteLine } from "./routeTracks";

export interface ShapesFile {
  format: string;
  tolerance_m?: number;
  shapes: [string, string, number][];
}

export interface DecodedShape {
  id: string;
  line: LatLon[];
  /** Cumulative metres at each vertex (shape-local). */
  cum: number[];
  /** Offset of the clipped line along the full GTFS shape. */
  startM: number;
  lengthM: number;
}

export interface TripShape {
  shape: DecodedShape;
  /** Shape-local metres for each call of the trip (null where the pack has no distM). */
  callDistM: (number | null)[];
}

export const SHAPES_FORMAT_PREFIX = "commuteer-bus-shapes/";

export function isShapesFile(x: unknown): x is ShapesFile {
  const f = x as ShapesFile | null;
  return !!f && typeof f === "object" && typeof f.format === "string" && f.format.startsWith(SHAPES_FORMAT_PREFIX) && Array.isArray(f.shapes);
}

const decoded = new WeakMap<ShapesFile, Map<number, DecodedShape | null>>();

/** Decode (once per file) the shape at `idx`. */
export function decodedShape(file: ShapesFile | null | undefined, idx: number | null | undefined): DecodedShape | null {
  if (!file || idx === null || idx === undefined || idx < 0 || idx >= file.shapes.length) return null;
  let m = decoded.get(file);
  if (!m) decoded.set(file, (m = new Map()));
  if (m.has(idx)) return m.get(idx)!;
  let out: DecodedShape | null = null;
  try {
    const [id, enc, startM] = file.shapes[idx];
    const line = decodePolyline(enc);
    if (line.length >= 2) {
      const cum = cumulativeDistances(line);
      out = { id, line, cum, startM: Number.isFinite(startM) ? startM : 0, lengthM: cum[cum.length - 1] };
    }
  } catch {
    out = null;
  }
  m.set(idx, out);
  return out;
}

/** Shape and per-call shape distances for a trip, preferring user-refined GPS tracks over GTFS shapes. */
export function tripShape(pack: BusPack, tripId: string, file: ShapesFile | null | undefined = activeShapes()): TripShape | null {
  const trip = tripById(pack, tripId);
  if (!trip) return null;
  const routeName = pack.routes[trip[1]]?.[1] ?? "";
  const headsign = trip[3] ?? "";
  const refined = routeName ? getRefinedRouteLine(routeName, headsign) : null;
  if (refined && refined.length >= 2) {
    const cum = cumulativeDistances(refined);
    const shape: DecodedShape = {
      id: `user:${routeName}:${headsign}`,
      line: refined,
      cum,
      startM: 0,
      lengthM: cum[cum.length - 1],
    };
    const callDistM = trip[4].map((c) => {
      const st = pack.stops[c[0]];
      if (!st) return null;
      return projectPointToPolyline([st[2], st[3]], refined)?.alongM ?? null;
    });
    return { shape, callDistM };
  }
  if (!file) return null;
  const shape = decodedShape(file, trip[5]);
  if (!shape) return null;
  const callDistM = trip[4].map((c) => (typeof c[4] === "number" && Number.isFinite(c[4]) ? c[4] - shape.startM : null));
  return { shape, callDistM };
}

// ---- The active file (set by the data bundle / lazy loader) ------------------------------

let active: ShapesFile | null = null;

export function setActiveShapes(f: ShapesFile | null): void {
  active = f;
}

export function activeShapes(): ShapesFile | null {
  return active;
}

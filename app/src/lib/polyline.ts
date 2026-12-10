// Google encoded polylines (precision 5) and the geometry helpers M3 shapes need (#106):
// length, projecting a GPS fix onto the line (#107), and slicing between distances.

export type LatLon = [lat: number, lon: number];

const EARTH_R = 6_371_008.8;
const RAD = Math.PI / 180;

export function decodePolyline(str: string, precision = 5): LatLon[] {
  const factor = 10 ** precision;
  const out: LatLon[] = [];
  let i = 0;
  let lat = 0;
  let lon = 0;
  const next = (): number => {
    let result = 0;
    let shift = 0;
    let b: number;
    do {
      if (i >= str.length) throw new Error("Truncated polyline");
      b = str.charCodeAt(i++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < str.length) {
    lat += next();
    lon += next();
    out.push([lat / factor, lon / factor]);
  }
  return out;
}

export function encodePolyline(points: readonly LatLon[], precision = 5): string {
  const factor = 10 ** precision;
  let out = "";
  let pLat = 0;
  let pLon = 0;
  const put = (delta: number) => {
    let v = delta < 0 ? ~(delta << 1) : delta << 1;
    while (v >= 0x20) {
      out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      v >>= 5;
    }
    out += String.fromCharCode(v + 63);
  };
  for (const [lat, lon] of points) {
    const a = Math.round(lat * factor);
    const b = Math.round(lon * factor);
    put(a - pLat);
    put(b - pLon);
    pLat = a;
    pLon = b;
  }
  return out;
}

/** Great-circle distance in metres. */
export function haversineM(a: LatLon, b: LatLon): number {
  const dLat = (b[0] - a[0]) * RAD;
  const dLon = (b[1] - a[1]) * RAD;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * RAD) * Math.cos(b[0] * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Cumulative distance (m) at each vertex; first is 0, last is the total length. */
export function cumulativeDistances(line: readonly LatLon[]): number[] {
  const out = new Array<number>(line.length);
  let d = 0;
  for (let i = 0; i < line.length; i++) {
    if (i > 0) d += haversineM(line[i - 1], line[i]);
    out[i] = d;
  }
  return out;
}

export function polylineLengthM(line: readonly LatLon[]): number {
  let d = 0;
  for (let i = 1; i < line.length; i++) d += haversineM(line[i - 1], line[i]);
  return d;
}

export interface Projection {
  /** Closest point on the line. */
  point: LatLon;
  /** Distance along the line from its start to `point`, in metres. */
  alongM: number;
  /** Distance from the query point to the line, in metres. */
  offsetM: number;
  /** Index of the segment's first vertex. */
  segment: number;
  /** Fraction along that segment (0–1). */
  t: number;
}

/**
 * Project `p` onto the line. Each segment is treated as straight in a local equirectangular
 * frame (exact enough for segments of a few km at Irish latitudes).
 */
export function projectPointToPolyline(p: LatLon, line: readonly LatLon[]): Projection | null {
  if (line.length === 0) return null;
  if (line.length === 1) return { point: line[0], alongM: 0, offsetM: haversineM(p, line[0]), segment: 0, t: 0 };
  const kx = Math.cos(p[0] * RAD) * RAD * EARTH_R;
  const ky = RAD * EARTH_R;
  let best: Projection | null = null;
  let along = 0;
  for (let i = 0; i < line.length - 1; i++) {
    const a = line[i];
    const b = line[i + 1];
    const ax = (a[1] - p[1]) * kx;
    const ay = (a[0] - p[0]) * ky;
    const bx = (b[1] - p[1]) * kx;
    const by = (b[0] - p[0]) * ky;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.min(1, Math.max(0, -(ax * dx + ay * dy) / len2));
    const qx = ax + t * dx;
    const qy = ay + t * dy;
    const offset = Math.hypot(qx, qy);
    const segLen = haversineM(a, b);
    if (!best || offset < best.offsetM) {
      best = {
        point: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t],
        alongM: along + segLen * t,
        offsetM: offset,
        segment: i,
        t,
      };
    }
    along += segLen;
  }
  return best;
}

/** The point `distM` metres along the line (clamped to its ends). */
export function pointAtDistance(line: readonly LatLon[], distM: number): LatLon | null {
  if (line.length === 0) return null;
  if (distM <= 0) return line[0];
  let d = 0;
  for (let i = 1; i < line.length; i++) {
    const seg = haversineM(line[i - 1], line[i]);
    if (d + seg >= distM) {
      const t = seg === 0 ? 0 : (distM - d) / seg;
      const a = line[i - 1];
      const b = line[i];
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    }
    d += seg;
  }
  return line[line.length - 1];
}

/** The part of the line between `fromM` and `toM` metres along it (order-insensitive, clamped). */
export function slicePolyline(line: readonly LatLon[], fromM: number, toM: number): LatLon[] {
  if (line.length < 2) return [...line];
  const lo = Math.min(fromM, toM);
  const hi = Math.max(fromM, toM);
  const cum = cumulativeDistances(line);
  const total = cum[cum.length - 1];
  const a = Math.max(0, Math.min(total, lo));
  const b = Math.max(0, Math.min(total, hi));
  const out: LatLon[] = [pointAtDistance(line, a)!];
  for (let i = 0; i < line.length; i++) if (cum[i] > a && cum[i] < b) out.push(line[i]);
  out.push(pointAtDistance(line, b)!);
  return fromM > toM ? out.reverse() : out;
}

// Which side of a stop its name goes on: the one that hides the least of the road, and not the bus.
export type Side = "top" | "bottom" | "left" | "right";
type At = readonly [number, number];

/** How far from the stop the road is looked at, and between two looks, in pixels. */
const NEAR = 90, STEP = 6;
/** The name's height with its time, and its distance from the stop. */
const TALL = 38, GAP = 9;

/** Screen pixels at a Leaflet zoom. */
function pixels([lat, lon]: At, zoom: number): [number, number] {
  const size = 256 * 2 ** zoom, s = Math.sin((lat * Math.PI) / 180);
  return [((lon + 180) / 360) * size, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * size];
}

/** Something already on the map near the stop: another name, or your own dot. */
export interface Taken { at: At; half: number; dx?: number; dy?: number; tall?: number }
type Box = [number, number, number, number];
const boxesOf = (half: number): Record<Side, Box> => ({
  top: [-half, -GAP - TALL, half, -GAP], bottom: [-half, GAP, half, GAP + TALL],
  left: [-GAP - 2 * half, -TALL / 2, -GAP, TALL / 2], right: [GAP, -TALL / 2, GAP + 2 * half, TALL / 2],
});
/** Whether the name on this side lies over any of them. */
export function labelHits(stop: At, half: number, side: Side, taken: readonly Taken[], zoom: number): boolean {
  const [sx, sy] = pixels(stop, zoom), [l, t, r, b] = boxesOf(half)[side];
  return taken.some((k) => {
    const [px, py] = pixels(k.at, zoom), x = px - sx + (k.dx ?? 0), y = py - sy + (k.dy ?? 0), h = (k.tall ?? TALL) / 2;
    return x + k.half > l && x - k.half < r && y + h > t && y - h < b;
  });
}

export function labelSide(stop: At, half: number, line: readonly At[], bus: At | null, zoom: number, taken: readonly Taken[] = []): Side {
  const [sx, sy] = pixels(stop, zoom);
  const off = (p: At): [number, number] => { const [x, y] = pixels(p, zoom); return [x - sx, y - sy]; };
  const road: [number, number][] = [];
  for (let i = 1; i < line.length; i++) {
    const a = off(line[i - 1]), b = off(line[i]);
    if (Math.min(a[0], b[0]) > NEAR || Math.max(a[0], b[0]) < -NEAR || Math.min(a[1], b[1]) > NEAR || Math.max(a[1], b[1]) < -NEAR) continue;
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / STEP));
    for (let k = 0; k < n; k++) {
      const p: [number, number] = [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n];
      if (Math.hypot(p[0], p[1]) <= NEAR) road.push(p);
    }
  }
  const at = bus && off(bus);
  const boxes = boxesOf(half);
  const cost = (side: Side) => {
    const [l, t, r, b] = boxes[side];
    let c = side === "left" || side === "right" ? 2 : 0; // over or under it reads best
    for (const [x, y] of road) if (x > l - 3 && x < r + 3 && y > t - 3 && y < b + 3) c++;
    if (at && at[0] > l - 32 && at[0] < r + 32 && at[1] > t - 16 && at[1] < b + 16) c += 40;
    if (labelHits(stop, half, side, taken, zoom)) c += 80;
    return c;
  };
  // Even, it goes on the far side of the bus.
  const order: Side[] = !at || at[1] > 0 ? ["top", "bottom", "right", "left"] : ["bottom", "top", "right", "left"];
  return order.reduce((best, s) => (cost(s) < cost(best) ? s : best));
}

/** Where the name's middle is from the stop, for keeping the map's own names out of it. */
export const labelAt = (side: Side, half: number): { dx: number; dy: number } =>
  side === "top" ? { dx: 0, dy: -28 } : side === "bottom" ? { dx: 0, dy: 28 } : { dx: side === "left" ? -half - 10 : half + 10, dy: 0 };
export const labelOffset = (side: Side): [number, number] =>
  side === "top" ? [0, -10] : side === "bottom" ? [0, 10] : side === "left" ? [-10, 0] : [10, 0];

"""Cut the national GTFS timetable down to a region, small enough to ship in the app.

The national file is ~200 MB. A pack keeps every bus that calls within a radius of a
point, with all of its stops (so Athlone to Dublin or Galway works), and which dates each
trip runs (calendar + calendar_dates resolved into a bitmask), so the phone can answer
"next buses from A to B" offline. `build_rail` does the same for every train in Ireland.

Route shapes go in a separate, lazily loaded `bus-shapes.json` beside the pack
(Douglas-Peucker at 6 m, Google-polyline encoded), so the timetable stays small.

Pack format `commuteer-bus-pack/2` (readers of /1 keep working: only optional
trailing fields were added):
  routes: [route_id, short_name, agency, route_color, route_text_color]  ("" = unset)
  trips:  [trip_id, route, service, headsign, calls, shapeIdx?]  (index into shapes)
  calls:  [stop, sequence, arrive_min, depart_min, distM?, rules?]
          distM = metres along the shape (null when unknown and rules follow);
          rules = 1 no boarding, 2 no getting off, 3 neither (e.g. set-down only in Dublin)
  codes:  rail only, the train number of each trip ("A703"), in the order of `trips`

Standard library only, so the same code can later run in the nightly Lambda.

    uv run commuteer-buses pack --gtfs data/gtfs/GTFS_All.zip --out app/src/data/bus-pack.json
    # also writes app/src/data/bus-shapes.json (override with --shapes-out)
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import itertools
import json
import logging
import math
import re
import zipfile
from collections import defaultdict
from collections.abc import Container, Iterator
from dataclasses import dataclass, field
from datetime import date, timedelta
from pathlib import Path
from typing import Any

ATHLONE = (53.4239, -7.9407)
WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
BUS_ROUTE_TYPES = {"3", "700", "702", "704", "711", "712", "715"}  # GTFS bus/coach types
PACK_FORMAT = "commuteer-bus-pack/2"
SHAPES_FORMAT = "commuteer-bus-shapes/1"
SHAPE_TOLERANCE_M = 6.0
RAIL_ROUTE_TYPE = "2"
NO_BOARDING, NO_ALIGHTING = 1, 2
SHAPES_BUDGET_BYTES = 420 * 1024
EARTH_M = 6_371_000.0
_HEX_COLOUR = re.compile(r"^[0-9A-F]{6}$")

log = logging.getLogger(__name__)

Point = tuple[float, float]  # (lat, lon)


def km_between(a: tuple[float, float], b: tuple[float, float]) -> float:
    lat = math.radians((a[0] + b[0]) / 2)
    dy = math.radians(a[0] - b[0])
    dx = math.radians(a[1] - b[1]) * math.cos(lat)
    return 6371 * math.hypot(dx, dy)


def gtfs_minutes(hms: str) -> int:
    """GTFS times can pass 24:00 for trips after midnight; keep them as minutes."""
    h, m, s = hms.split(":")
    return int(h) * 60 + int(m) + round(int(s) / 60)


def active_dates(
    service: dict[str, str] | None, exceptions: dict[date, str], start: date, days: int
) -> str:
    """Bitmask string over `days` days from `start`: '1' if the service runs."""
    bits = []
    for i in range(days):
        d = start + timedelta(days=i)
        runs = False
        if service is not None:
            in_range = service["start_date"] <= d.strftime("%Y%m%d") <= service["end_date"]
            runs = in_range and service[WEEKDAYS[d.weekday()]] == "1"
        if exceptions.get(d) == "1":
            runs = True
        elif exceptions.get(d) == "2":
            runs = False
        bits.append("1" if runs else "0")
    return "".join(bits)


def gtfs_colour(value: str | None) -> str:
    """`route_color` / `route_text_color` as 6 upper-case hex digits, or "" if unset/invalid."""
    v = (value or "").strip().lstrip("#").upper()
    return v if _HEX_COLOUR.match(v) else ""


def metres_between(a: Point, b: Point) -> float:
    return km_between(a, b) * 1000


def _to_xy(p: Point, lat0: float) -> tuple[float, float]:
    """Local equirectangular projection in metres (accurate to <0.1% over a region)."""
    return (
        math.radians(p[1]) * math.cos(math.radians(lat0)) * EARTH_M,
        math.radians(p[0]) * EARTH_M,
    )


def _project(
    p: tuple[float, float], a: tuple[float, float], b: tuple[float, float]
) -> tuple[float, float]:
    """(distance from p to segment ab, fraction along ab of the closest point)."""
    dx, dy = b[0] - a[0], b[1] - a[1]
    if dx == 0 and dy == 0:
        return math.hypot(p[0] - a[0], p[1] - a[1]), 0.0
    t = max(0.0, min(1.0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy)))
    return math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy)), t


def _segment_distance(
    p: tuple[float, float], a: tuple[float, float], b: tuple[float, float]
) -> float:
    return _project(p, a, b)[0]


def simplify(points: list[Point], tolerance_m: float = SHAPE_TOLERANCE_M) -> list[Point]:
    """Douglas-Peucker: drop points closer than `tolerance_m` to the simplified line."""
    if len(points) < 3:
        return list(points)
    lat0 = sum(p[0] for p in points) / len(points)
    xy = [_to_xy(p, lat0) for p in points]
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:  # iterative, so long shapes can't hit the recursion limit
        first, last = stack.pop()
        best, best_i = -1.0, -1
        for i in range(first + 1, last):
            d = _segment_distance(xy[i], xy[first], xy[last])
            if d > best:
                best, best_i = d, i
        if best_i >= 0 and best > tolerance_m:
            keep[best_i] = True
            stack += [(first, best_i), (best_i, last)]
    return [p for p, k in zip(points, keep, strict=True) if k]


def encode_polyline(points: list[Point], precision: int = 5) -> str:
    """Google encoded polyline algorithm format."""
    factor = 10**precision
    out: list[str] = []
    prev_lat = prev_lon = 0
    for lat, lon in points:
        ilat, ilon = round(lat * factor), round(lon * factor)
        for delta in (ilat - prev_lat, ilon - prev_lon):
            v = ~(delta << 1) if delta < 0 else delta << 1
            while v >= 0x20:
                out.append(chr((0x20 | (v & 0x1F)) + 63))
                v >>= 5
            out.append(chr(v + 63))
        prev_lat, prev_lon = ilat, ilon
    return "".join(out)


def decode_polyline(encoded: str, precision: int = 5) -> list[Point]:
    factor = 10**precision
    points: list[Point] = []
    i = lat = lon = 0
    while i < len(encoded):
        deltas = []
        for _ in range(2):
            shift = result = 0
            while True:
                b = ord(encoded[i]) - 63
                i += 1
                result |= (b & 0x1F) << shift
                shift += 5
                if b < 0x20:
                    break
            deltas.append(~(result >> 1) if result & 1 else result >> 1)
        lat += deltas[0]
        lon += deltas[1]
        points.append((lat / factor, lon / factor))
    return points


def _path_length_m(points: list[Point]) -> float:
    return sum(metres_between(a, b) for a, b in itertools.pairwise(points))


def _dist_unit_to_m(shapes: dict[str, list[tuple[Point, float | None]]]) -> float:
    """GTFS leaves `shape_dist_traveled` units open. Compare with the geometry: metres or km."""
    ratios = []
    for pts in shapes.values():
        dists = [d for _, d in pts if d is not None]
        if dists and max(dists) > 0:
            ratios.append(_path_length_m([p for p, _ in pts]) / max(dists))
    if not ratios:
        return 1.0
    ratios.sort()
    return 1000.0 if ratios[len(ratios) // 2] > 100 else 1.0


@dataclass
class Shape:
    """A GTFS shape in sequence order, with metres along it at every point."""

    points: list[Point]
    along_m: list[float]
    xy: list[tuple[float, float]] = field(default_factory=list)  # local metres, for projection

    def __post_init__(self) -> None:
        lat0 = sum(p[0] for p in self.points) / len(self.points)
        self.xy = [_to_xy(p, lat0) for p in self.points]
        self._lat0 = lat0

    @classmethod
    def from_gtfs(cls, pts: list[tuple[Point, float | None]], unit: float) -> Shape:
        points = [p for p, _ in pts]
        given = [d for _, d in pts if d is not None]
        if len(given) == len(pts) and all(b >= a for a, b in itertools.pairwise(given)):
            along = [d * unit for d in given]
        else:  # missing or inconsistent: measure the geometry instead
            along = [0.0]
            for a, b in itertools.pairwise(points):
                along.append(along[-1] + metres_between(a, b))
        return cls(points, along)

    def locate(self, p: Point, from_seg: int = 0, near_m: float = 30.0) -> tuple[float, int]:
        """Metres along the shape where it passes `p`, searching forward from `from_seg`.

        Takes the first close pass (within `near_m`), so a stop on a loop or an out-and-back
        road is matched on the pass the trip actually reaches next."""
        q = _to_xy(p, self._lat0)
        best, best_seg, best_t = math.inf, from_seg, 0.0
        for i in range(from_seg, len(self.xy) - 1):
            d, t = _project(q, self.xy[i], self.xy[i + 1])
            if d < best:
                best, best_seg, best_t = d, i, t
            elif best <= near_m and d > best + 200:
                break  # moved well away after a close pass
        if len(self.xy) < 2:
            return self.along_m[0], 0
        a, b = self.along_m[best_seg], self.along_m[best_seg + 1]
        return a + best_t * (b - a), best_seg


def build_shapes_file(
    shapes: dict[str, Shape], tolerance_m: float = SHAPE_TOLERANCE_M
) -> list[list[Any]]:
    """[[shape_id, polyline, start_m], ...] in the order of `shapes`."""
    return [
        [sid, encode_polyline(simplify(shape.points, tolerance_m)), round(shape.along_m[0])]
        for sid, shape in shapes.items()
    ]


@dataclass(frozen=True)
class Call:
    sequence: int
    stop_id: str
    arrive: int  # minutes after the service day's midnight
    depart: int
    dist: float | None  # shape_dist_traveled, in the feed's own unit
    rules: int = 0  # NO_BOARDING | NO_ALIGHTING


def _csv(z: zipfile.ZipFile, name: str) -> Iterator[dict[str, str]]:
    yield from csv.DictReader(io.TextIOWrapper(z.open(name), "utf-8-sig"))


def _trips_calling_at(z: zipfile.ZipFile, trips: Container[str], stops: Container[str]) -> set[str]:
    """Trips with at least one stop in `stops`. Plain rows: stop_times has 11 million."""
    rows = csv.reader(io.TextIOWrapper(z.open("stop_times.txt"), "utf-8-sig"))
    head = next(rows)
    ti, si = head.index("trip_id"), head.index("stop_id")
    return {r[ti] for r in rows if r[si] in stops and r[ti] in trips}


def _read_calls(
    z: zipfile.ZipFile, trips: Container[str], stops: Container[str]
) -> dict[str, list[Call]]:
    """Every call of `trips` in order; trips with fewer than two are dropped."""
    rows = csv.reader(io.TextIOWrapper(z.open("stop_times.txt"), "utf-8-sig"))
    at = {name: i for i, name in enumerate(next(rows))}
    ti, si, qi = at["trip_id"], at["stop_id"], at["stop_sequence"]
    ai, di = at["arrival_time"], at["departure_time"]
    xi, pi, oi = (at.get(k) for k in ("shape_dist_traveled", "pickup_type", "drop_off_type"))
    calls: dict[str, list[Call]] = defaultdict(list)
    for r in rows:
        if r[ti] not in trips or r[si] not in stops:
            continue
        dist = r[xi].strip() if xi is not None else ""
        rules = (NO_BOARDING if pi is not None and r[pi] == "1" else 0) | (
            NO_ALIGHTING if oi is not None and r[oi] == "1" else 0
        )
        calls[r[ti]].append(
            Call(
                int(r[qi]),
                r[si],
                gtfs_minutes(r[ai]),
                gtfs_minutes(r[di]),
                float(dist) if dist else None,
                rules,
            )
        )
    return {t: sorted(c, key=lambda x: x.sequence) for t, c in calls.items() if len(c) >= 2}


def _calendar_masks(
    z: zipfile.ZipFile, service_ids: set[str], start: date, days: int
) -> dict[str, str]:
    calendar = {c["service_id"]: c for c in _csv(z, "calendar.txt")}
    exceptions: dict[str, dict[date, str]] = defaultdict(dict)
    for ex in _csv(z, "calendar_dates.txt"):
        d = date(int(ex["date"][:4]), int(ex["date"][4:6]), int(ex["date"][6:]))
        exceptions[ex["service_id"]][d] = ex["exception_type"]
    return {s: active_dates(calendar.get(s), exceptions[s], start, days) for s in service_ids}


def _call_row(stop: int, c: Call, dist: float | None, first: bool, last: bool) -> list[Any]:
    row: list[Any] = [stop, c.sequence, c.arrive, c.depart]
    if dist is not None:
        row.append(round(dist))
    # Every trip's first stop is board-only and its last is alight-only: no need to say so.
    rules = c.rules & ~(NO_ALIGHTING if first else 0) & ~(NO_BOARDING if last else 0)
    if rules:
        if dist is None:
            row.append(None)
        row.append(rules)
    return row


def _stamp_version(pack: dict[str, Any], start: date) -> None:
    digest = hashlib.sha256(json.dumps(pack, separators=(",", ":")).encode("utf-8"))
    pack["version"] = f"{start.isoformat()}-{digest.hexdigest()[:8]}"


def shapes_size(shapes_doc: dict[str, Any]) -> int:
    return len(json.dumps(shapes_doc, separators=(",", ":")).encode("utf-8"))


def build_pack(
    gtfs_zip: Path,
    center: tuple[float, float] = ATHLONE,
    radius_km: float = 40,
    start: date | None = None,
    days: int = 120,
) -> dict[str, Any]:
    return build_bundle(gtfs_zip, center, radius_km, start, days)[0]


def build_bundle(
    gtfs_zip: Path,
    center: tuple[float, float] = ATHLONE,
    radius_km: float = 40,
    start: date | None = None,
    days: int = 120,
    shapes_budget: int = SHAPES_BUDGET_BYTES,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """(pack, shapes file). The shapes file is loaded lazily by the app, never bundled inside."""
    start = start or date.today()
    with zipfile.ZipFile(gtfs_zip) as z:
        names = set(z.namelist())
        agencies = {a["agency_id"]: a["agency_name"] for a in _csv(z, "agency.txt")}
        routes = {
            r["route_id"]: r for r in _csv(z, "routes.txt") if r["route_type"] in BUS_ROUTE_TYPES
        }
        stops = {s["stop_id"]: s for s in _csv(z, "stops.txt") if s["stop_lat"]}
        local = {
            sid
            for sid, s in stops.items()
            if km_between(center, (float(s["stop_lat"]), float(s["stop_lon"]))) <= radius_km
        }
        trips = {t["trip_id"]: t for t in _csv(z, "trips.txt") if t["route_id"] in routes}
        # Every bus that calls in the region, with all its stops: a bus cut off at the edge
        # couldn't be looked up to Dublin or Galway.
        kept = _read_calls(z, _trips_calling_at(z, trips, local), stops)
        services = _calendar_masks(z, {trips[t]["service_id"] for t in kept}, start, days)
        kept = {t: c for t, c in kept.items() if "1" in services[trips[t]["service_id"]]}

        # Shapes of kept trips only, deduplicated by shape_id.
        wanted = {trips[t].get("shape_id", "") for t in kept} - {""}
        raw_shapes: dict[str, list[tuple[int, Point, float | None]]] = defaultdict(list)
        if wanted and "shapes.txt" in names:
            for sh in _csv(z, "shapes.txt"):
                if sh["shape_id"] in wanted:
                    dist = (sh.get("shape_dist_traveled") or "").strip()
                    raw_shapes[sh["shape_id"]].append(
                        (
                            int(sh["shape_pt_sequence"]),
                            (float(sh["shape_pt_lat"]), float(sh["shape_pt_lon"])),
                            float(dist) if dist else None,
                        )
                    )

    shapes = {
        sid: [(p, d) for _, p, d in sorted(pts, key=lambda x: x[0])]
        for sid, pts in sorted(raw_shapes.items())
        if len(pts) >= 2
    }
    unit = _dist_unit_to_m(shapes)
    geo = {sid: Shape.from_gtfs(pts, unit) for sid, pts in shapes.items()}
    shape_index = {sid: i for i, sid in enumerate(geo)}

    used_stops = sorted({c.stop_id for cs in kept.values() for c in cs})
    stop_index = {s: i for i, s in enumerate(used_stops)}
    used_routes = sorted({trips[t]["route_id"] for t in kept})
    route_index = {r: i for i, r in enumerate(used_routes)}
    used_services = sorted({trips[t]["service_id"] for t in kept})
    service_index = {s: i for i, s in enumerate(used_services)}

    # Feeds without stop_times.shape_dist_traveled (TFI's) still get distM: each stop is
    # located on its trip's shape, moving forward only. Trips sharing a shape share the work.
    located: dict[tuple[str, str, int], tuple[float, int]] = {}

    def distances(sid: str, cs: list[Call]) -> list[float | None]:
        if all(c.dist is not None for c in cs):
            return [None if c.dist is None else c.dist * unit for c in cs]
        shape = geo.get(sid)
        if shape is None:
            return [None] * len(cs)
        out: list[float | None] = []
        seg = 0
        for c in cs:
            key = (sid, c.stop_id, seg)
            if key not in located:
                p = (float(stops[c.stop_id]["stop_lat"]), float(stops[c.stop_id]["stop_lon"]))
                located[key] = shape.locate(p, seg)
            dist, seg = located[key]
            # Two stops on one segment can project slightly out of order: never go backwards.
            out.append(max(dist, out[-1] or 0.0) if out else dist)
        return out

    def trip_row(tid: str, cs: list[Call]) -> list[Any]:
        t = trips[tid]
        sid = t.get("shape_id", "")
        last = len(cs) - 1
        calls_out = [
            _call_row(stop_index[c.stop_id], c, dist, i == 0, i == last)
            for i, (c, dist) in enumerate(zip(cs, distances(sid, cs), strict=True))
        ]
        trip: list[Any] = [
            tid,
            route_index[t["route_id"]],
            service_index[t["service_id"]],
            t["trip_headsign"],
            calls_out,
        ]
        if sid in shape_index:
            trip.append(shape_index[sid])  # shapeIdx
        return trip

    pack: dict[str, Any] = {
        "format": PACK_FORMAT,
        "start": start.isoformat(),
        "days": days,
        "center": center,
        "radius_km": radius_km,
        "stops": [
            [
                s,
                stops[s]["stop_name"],
                round(float(stops[s]["stop_lat"]), 5),
                round(float(stops[s]["stop_lon"]), 5),
            ]
            for s in used_stops
        ],
        # [route_id, short_name, agency, route_color, route_text_color]
        "routes": [
            [
                r,
                routes[r]["route_short_name"],
                agencies.get(routes[r]["agency_id"], ""),
                gtfs_colour(routes[r].get("route_color")),
                gtfs_colour(routes[r].get("route_text_color")),
            ]
            for r in used_routes
        ],
        "services": [services[s] for s in used_services],
        # [trip_id, route, service, headsign, [[stop, seq, arrive, depart, distM?], ...], shapeIdx?]
        "trips": [trip_row(tid, c) for tid, c in sorted(kept.items())],
    }
    _stamp_version(pack, start)

    # Enforce the raw size budget: coarsen the tolerance before giving up.
    shapes_doc: dict[str, Any] = {}
    for tolerance in (SHAPE_TOLERANCE_M, 10.0, 15.0, 25.0, 40.0):
        shapes_doc = {
            "format": SHAPES_FORMAT,
            "pack": pack["version"],
            "tolerance_m": tolerance,
            # [shape_id, google polyline (precision 5), metres along the shape at its first point]
            "shapes": build_shapes_file(geo, tolerance),
        }
        size = shapes_size(shapes_doc)
        if size <= shapes_budget:
            break
        log.warning(
            "bus-shapes.json is %.0f KB at %.0f m tolerance (budget %.0f KB); coarsening",
            size / 1024, tolerance, shapes_budget / 1024,
        )  # fmt: skip
    else:
        raise ValueError(
            f"bus-shapes.json is {size / 1024:.0f} KB even at 40 m tolerance "
            f"(budget {shapes_budget / 1024:.0f} KB)"
        )
    return pack, shapes_doc


def rail_line_name(route: dict[str, str]) -> str:
    """The line only: "Dublin - Galway - Outbound - Outbound" without its direction."""
    name = route.get("route_long_name") or route["route_short_name"] or "Train"
    parts = [p for p in name.split(" - ") if p.lower() not in ("inbound", "outbound")]
    return " \N{EN DASH} ".join(parts)


def build_rail(gtfs_zip: Path, start: date | None = None, days: int = 120) -> dict[str, Any]:
    """Every train in Ireland, in the bus pack's format plus each trip's train number."""
    start = start or date.today()
    with zipfile.ZipFile(gtfs_zip) as z:
        agencies = {a["agency_id"]: a["agency_name"] for a in _csv(z, "agency.txt")}
        routes = {
            r["route_id"]: r for r in _csv(z, "routes.txt") if r["route_type"] == RAIL_ROUTE_TYPE
        }
        stops = {s["stop_id"]: s for s in _csv(z, "stops.txt") if s["stop_lat"]}
        trips = {t["trip_id"]: t for t in _csv(z, "trips.txt") if t["route_id"] in routes}
        kept = _read_calls(z, trips, stops)
        services = _calendar_masks(z, {trips[t]["service_id"] for t in kept}, start, days)
    kept = {t: c for t, c in sorted(kept.items()) if "1" in services[trips[t]["service_id"]]}
    used_stops = sorted({c.stop_id for cs in kept.values() for c in cs})
    used_routes = sorted({trips[t]["route_id"] for t in kept})
    used_services = sorted({trips[t]["service_id"] for t in kept})
    si, ri, vi = (
        {x: i for i, x in enumerate(xs)} for xs in (used_stops, used_routes, used_services)
    )
    pack: dict[str, Any] = {
        "format": PACK_FORMAT,
        "start": start.isoformat(),
        "days": days,
        "stops": [
            [
                s,
                stops[s]["stop_name"],
                round(float(stops[s]["stop_lat"]), 5),
                round(float(stops[s]["stop_lon"]), 5),
            ]
            for s in used_stops
        ],
        "routes": [
            [
                r,
                rail_line_name(routes[r]),
                agencies.get(routes[r]["agency_id"], "Irish Rail"),
                "",
                "",
            ]
            for r in used_routes
        ],
        "services": [services[s] for s in used_services],
        "trips": [
            [
                t,
                ri[trips[t]["route_id"]],
                vi[trips[t]["service_id"]],
                trips[t]["trip_headsign"],
                [
                    _call_row(si[c.stop_id], c, None, i == 0, i == len(cs) - 1)
                    for i, c in enumerate(cs)
                ],
            ]
            for t, cs in kept.items()
        ],
        "codes": [trips[t].get("trip_short_name", "") for t in kept],
    }
    _stamp_version(pack, start)
    return pack


class _StagingSink:
    """Writes `gold/app-data/...` keys under `gold/app-data/staging/...` (dry runs)."""

    def __init__(self, sink: Any, prefix: str = "gold/app-data") -> None:
        self.sink, self.prefix = sink, prefix

    def _key(self, key: str) -> str:
        return key.replace(f"{self.prefix}/", f"{self.prefix}/staging/", 1)

    def put(self, key: str, data: bytes) -> None:
        self.sink.put(self._key(key), data)

    def get(self, key: str) -> bytes:
        data: bytes = self.sink.get(self._key(key))
        return data


def check_bundle(
    pack: dict[str, Any], shapes: dict[str, Any], rail: dict[str, Any] | None = None
) -> dict[str, int]:
    """Gzipped size of each part; raises if one breaks a budget (4 MB part, 420 KB raw shapes)."""
    import gzip

    from commuteer.collector.handlers import MAX_PART_BYTES

    sizes = {}
    for part, doc in (("pack", pack), ("shapes", shapes), ("rail", rail)):
        if doc is None:
            continue
        sizes[part] = len(gzip.compress(json.dumps(doc, separators=(",", ":")).encode(), mtime=0))
        if sizes[part] >= MAX_PART_BYTES:
            raise ValueError(f"{part} is {sizes[part]:,} bytes gzipped (limit {MAX_PART_BYTES:,})")
    if shapes_size(shapes) > SHAPES_BUDGET_BYTES:
        raise ValueError(
            f"shapes is {shapes_size(shapes):,} bytes raw (budget {SHAPES_BUDGET_BYTES:,})"
        )
    return sizes


def publish_bundle(
    sink: Any,
    pack: dict[str, Any],
    shapes: dict[str, Any],
    day: date,
    staging: bool = False,
    rail: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Upload pack, shapes and trains as content-addressed parts and merge them into the manifest.

    Same layout as the nightly bands export (`handlers.publish_part`), which keeps the other
    manifest entries. With `staging`, everything (manifest too) goes under `staging/`."""
    from commuteer.collector.handlers import MANIFEST_KEY, publish_part

    check_bundle(pack, shapes, rail)
    target = _StagingSink(sink) if staging else sink
    entries = {
        "pack": publish_part(target, "pack", pack, day),
        "shapes": publish_part(target, "shapes", shapes, day),
    }
    if rail is not None:
        entries["rail"] = publish_part(target, "rail", rail, day)
    try:
        manifest: dict[str, Any] = json.loads(target.get(MANIFEST_KEY))
    except Exception as e:  # missing on the very first publish (or first dry run)
        if not (isinstance(e, FileNotFoundError) or "NoSuchKey" in str(e)):
            raise  # e.g. AccessDenied: never overwrite a manifest we couldn't read
        manifest = {}
    manifest.update(entries)
    target.put(MANIFEST_KEY, json.dumps(manifest, indent=1, sort_keys=True).encode())
    return entries


def days_left(pack: dict[str, Any], today: date | None = None) -> int:
    """Days of timetable a pack still covers from `today` (negative once expired)."""
    end = date.fromisoformat(pack["start"]) + timedelta(days=int(pack["days"]))
    return (end - (today or date.today())).days


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="commuteer-buses")
    sub = parser.add_subparsers(dest="command", required=True)
    pk = sub.add_parser("pack", help="build a regional bus timetable pack for the app")
    pk.add_argument("--gtfs", type=Path, required=True)
    pk.add_argument("--out", type=Path, default=Path("app/src/data/bus-pack.json"))
    pk.add_argument(
        "--shapes-out", type=Path, default=None, help="default: bus-shapes.json beside --out"
    )
    pk.add_argument(
        "--rail-out", type=Path, default=None, help="default: rail-pack.json beside --out"
    )
    pk.add_argument("--lat", type=float, default=ATHLONE[0])
    pk.add_argument("--lon", type=float, default=ATHLONE[1])
    pk.add_argument("--radius-km", type=float, default=40)
    pk.add_argument("--days", type=int, default=120)

    pub = sub.add_parser("publish", help="upload a pack + shapes to the app data bundle in S3")
    pub.add_argument("--pack", type=Path, required=True)
    pub.add_argument("--shapes", type=Path, required=True)
    pub.add_argument("--rail", type=Path, help="train timetable (rail-pack.json)")
    pub.add_argument("--bucket", help="S3 data bucket (required unless --check-only)")
    pub.add_argument("--staging", action="store_true", help="dry run: write under staging/")
    pub.add_argument("--check-only", action="store_true", help="only check part sizes")
    dl = sub.add_parser("days-left", help="days of timetable a pack still covers")
    dl.add_argument("--pack", type=Path, required=True)

    hist = sub.add_parser(
        "history", help="actual bus stop times + scored live predictions for a day"
    )
    hist.add_argument("--date", type=date.fromisoformat, required=True)
    hist.add_argument("--gtfs", type=Path, required=True)
    hist.add_argument("--data", type=Path, default=Path("data"))

    tr = sub.add_parser("train", help="train and compare bus delay models")
    tr.add_argument("--data", type=Path, default=Path("data"))
    tr.add_argument("--tracking-uri", default="sqlite:///mlflow.db")
    tr.add_argument("--report", type=Path, default=Path("reports/bus_model_results.md"))
    tr.add_argument("--epochs", type=int, default=8)
    tr.add_argument(
        "--max-rows-per-day", type=int, default=None, help="sample busy days (whole trips)"
    )
    tr.add_argument("--max-train-rows", type=int, default=None, help="cap training rows")
    tr.add_argument(
        "--region-pack",
        type=Path,
        default=Path("app/src/data/bus-pack.json"),
        help="also score stops in this pack (the app's region) on their own",
    )
    bd = sub.add_parser("bands", help="export bus arrival-odds quantile bands for the app")
    bd.add_argument("--data", type=Path, default=Path("data"))
    bd.add_argument("--out", type=Path, default=Path("app/src/model/bus-bands.json"))
    bd.add_argument(
        "--pack",
        type=Path,
        default=Path("app/src/data/bus-pack.json"),
        help="keep only this pack's routes (the app can't show others)",
    )
    rd = sub.add_parser("rides", help="match trips recorded on the phone to the buses they were on")
    rd.add_argument("--trips", type=Path, required=True, help="zip shared by the app")
    rd.add_argument("--data", type=Path, default=Path("data"))
    rd.add_argument("--bucket", help="read the collected feed from S3 instead of --data")
    rd.add_argument("--out", type=Path, default=Path("data/rides/rides.csv"))
    args = parser.parse_args(argv)

    if args.command == "days-left":
        print(days_left(json.loads(args.pack.read_text(encoding="utf-8"))))
        return
    if args.command == "publish":
        pack = json.loads(args.pack.read_text(encoding="utf-8"))
        shapes = json.loads(args.shapes.read_text(encoding="utf-8"))
        rail = json.loads(args.rail.read_text(encoding="utf-8")) if args.rail else None
        if args.check_only:
            sizes = check_bundle(pack, shapes, rail)
            print(", ".join(f"{p} {b / 1024:.0f} KB gzipped" for p, b in sizes.items()))
            return
        if not args.bucket:
            parser.error("--bucket is required unless --check-only")
        from commuteer.collector.storage import S3Sink

        entries = publish_bundle(
            S3Sink(args.bucket), pack, shapes, date.today(), args.staging, rail
        )
        print(json.dumps(entries, indent=1))
        return
    if args.command == "history":
        from commuteer.buses.history import build_day
        from commuteer.collector.storage import LocalSink

        print(build_day(LocalSink(args.data), args.date, [args.gtfs]))
        return
    if args.command == "bands":
        from commuteer.buses.bands import export_bands

        routes = {r[1] for r in json.loads(args.pack.read_text(encoding="utf-8"))["routes"]}
        b = export_bands(args.data, args.out, routes)
        print(f"{b['rows']} rows over {b['days']} days -> {args.out}")
        return
    if args.command == "rides":
        from commuteer.buses.rides import export_rides
        from commuteer.collector.storage import LocalSink, S3Sink

        sink = S3Sink(args.bucket) if args.bucket else LocalSink(args.data)
        for line in export_rides(args.trips, sink, args.out):
            print(line)
        return
    if args.command == "train":
        from commuteer.buses.train import train_buses

        logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
        train_buses(
            args.data,
            args.tracking_uri,
            args.report,
            args.epochs,
            args.max_rows_per_day,
            args.max_train_rows,
            args.region_pack,
        )
        return

    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    pack, shapes = build_bundle(args.gtfs, (args.lat, args.lon), args.radius_km, days=args.days)
    shapes_out = args.shapes_out or args.out.with_name("bus-shapes.json")
    rail = build_rail(args.gtfs, days=args.days)
    rail_out = args.rail_out or args.out.with_name("rail-pack.json")
    for path, doc in ((args.out, pack), (shapes_out, shapes), (rail_out, rail)):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(doc, separators=(",", ":")), encoding="utf-8")
    size_kb = args.out.stat().st_size / 1024
    print(
        f"{len(pack['stops'])} stops, {len(pack['routes'])} routes, {len(pack['trips'])} trips, "
        f"{len(pack['services'])} services -> {args.out} ({size_kb:.0f} KB), "
        f"version {pack['version']}"
    )
    print(
        f"{len(shapes['shapes'])} shapes at {shapes['tolerance_m']:.0f} m -> {shapes_out} "
        f"({shapes_out.stat().st_size / 1024:.0f} KB)"
    )
    print(
        f"{len(rail['stops'])} stations, {len(rail['trips'])} trains -> {rail_out} "
        f"({rail_out.stat().st_size / 1024:.0f} KB)"
    )


if __name__ == "__main__":
    main()

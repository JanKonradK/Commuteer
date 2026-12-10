"""Export one weekday of bus history as a golden replay fixture for the app tests.

The app's live feeds (`?bbox=` / `?trips=` on the live-bus Lambda) return
`{feed_timestamp, trips, vehicles}`. This module rebuilds that response every
`interval_s` seconds across one service day, from the silver
`bus_stop_events` table (actual passage times reconstructed from GPS), and
writes the series as gzip JSON. The app's replay runner serves each snapshot
through a stubbed `fetch`, so radar, co-pilot and planner see a real day.

Only trips present in the app's timetable pack are exported (others can't be
resolved by the app), and stop coordinates come from that pack.

Vehicles are interpolated between consecutive observed stop passages, with a
deterministic 5-29 s GPS lag per trip. Trip updates carry every stop delay
observed at or before the snapshot time, as the TFI feed does after a bus
passes a stop.

If no silver history exists for the day, `--synthetic` builds stop events in
the same schema from the pack's timetable, with deterministic per-trip delays.

Usage:
    python -m commuteer.buses.replay_export --day 2026-10-28 \
        --pack app/src/data/bus-pack.json --out app/tests/replay/weekday.json.gz
"""

from __future__ import annotations

import argparse
import csv
import gzip
import io
import itertools
import json
import math
import zlib
from collections import defaultdict
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Any

from commuteer.buses.history import service_midnight, silver_key
from commuteer.collector.storage import LocalSink, Sink

SCHEMA = "commuteer-replay/1"
INTERVAL_S = 30
# Service day window: 04:00 to 04:00 the next morning, covering after-midnight trips.
DAY_START_S = 4 * 3600
DAY_END_S = 28 * 3600
AT_STOP_S = 20  # GPS fixes this close to a passage report "stopped at"
FEED_KEEP_S = 600


@dataclass(frozen=True)
class Passage:
    seq: int
    stop_id: str
    sched_s: float  # seconds since service midnight
    delay_s: float | None  # None: the bus was never matched to this stop

    def actual_s(self) -> float | None:
        return None if self.delay_s is None else self.sched_s + self.delay_s


@dataclass(frozen=True)
class PackIndex:
    coords: dict[str, tuple[float, float]]  # stop id -> (lat, lon)
    trip_ids: set[str]


def load_pack(path: Path) -> PackIndex:
    pack = json.loads(path.read_text(encoding="utf-8"))
    coords = {s[0]: (float(s[2]), float(s[3])) for s in pack["stops"]}
    return PackIndex(coords, {t[0] for t in pack["trips"]})


def read_events(sink: Sink, day: date) -> list[dict[str, str]]:
    raw = gzip.decompress(sink.get(silver_key("bus_stop_events", day))).decode()
    return list(csv.DictReader(io.StringIO(raw)))


def _stable(text: str) -> int:
    return zlib.crc32(text.encode())


def synthetic_events(pack_path: Path, day: date) -> list[dict[str, str]]:
    """Stop events in the silver schema from the pack's timetable for `day`.

    Each trip gets a deterministic delay that grows along the route, so the
    fixture has early, on-time and late buses without randomness."""
    pack = json.loads(pack_path.read_text(encoding="utf-8"))
    start = date.fromisoformat(pack["start"])
    idx = (day - start).days
    rows: list[dict[str, str]] = []
    for trip_id, route_idx, service_idx, _headsign, calls in pack["trips"]:
        if not 0 <= idx < pack["days"] or pack["services"][service_idx][idx] != "1":
            continue
        h = _stable(trip_id)
        base = (h % 9) - 2  # -2..+6 min
        drift = ((h >> 8) % 5) / 10  # 0..0.4 min per stop
        for i, (stop_idx, seq, arr, _dep) in enumerate(calls):
            delay = round(base + drift * i, 2)
            rows.append(
                {
                    "service_date": day.isoformat(),
                    "train_code": trip_id,
                    "route": pack["routes"][route_idx][0],
                    "station": pack["stops"][stop_idx][0],
                    "loc_order": str(seq),
                    "loc_type": "O" if i == 0 else "D" if i == len(calls) - 1 else "S",
                    "sched_arr_s": str(arr * 60.0),
                    "sched_dep_s": str(arr * 60.0),
                    "arr_delay_min": str(delay),
                    "dep_delay_min": str(delay),
                }
            )
    return rows


def passages_by_trip(rows: list[dict[str, str]], keep: set[str]) -> dict[str, list[Passage]]:
    trips: dict[str, list[Passage]] = defaultdict(list)
    for r in rows:
        if r["train_code"] not in keep:
            continue
        delay = r["arr_delay_min"]
        trips[r["train_code"]].append(
            Passage(
                seq=int(r["loc_order"]),
                stop_id=r["station"],
                sched_s=float(r["sched_arr_s"]),
                delay_s=round(float(delay) * 60) if delay else None,
            )
        )
    return {k: sorted(v, key=lambda p: p.seq) for k, v in sorted(trips.items())}


def _bearing(a: tuple[float, float], b: tuple[float, float]) -> float:
    lat1, lat2 = math.radians(a[0]), math.radians(b[0])
    dlon = math.radians(b[1] - a[1])
    y = math.sin(dlon) * math.cos(lat2)
    x = math.cos(lat1) * math.sin(lat2) - math.sin(lat1) * math.cos(lat2) * math.cos(dlon)
    return round((math.degrees(math.atan2(y, x)) + 360) % 360)


def vehicle_at(
    passages: list[Passage], coords: dict[str, tuple[float, float]], t_s: float
) -> dict[str, Any] | None:
    """Interpolated position at `t_s` (seconds since service midnight), or None
    outside the span of observed passages."""
    seen = [p for p in passages if p.actual_s() is not None and p.stop_id in coords]
    for a, b in itertools.pairwise(seen):
        ta, tb = a.actual_s(), b.actual_s()
        assert ta is not None and tb is not None
        if not ta <= t_s <= tb:
            continue
        pa, pb = coords[a.stop_id], coords[b.stop_id]
        f = 0.0 if tb <= ta else (t_s - ta) / (tb - ta)
        if t_s - ta <= AT_STOP_S:
            seq, status = a.seq, 1
        elif tb - t_s <= AT_STOP_S:
            seq, status = b.seq, 1
        else:
            seq, status = b.seq, 2
        return {
            "lat": round(pa[0] + (pb[0] - pa[0]) * f, 5),
            "lon": round(pa[1] + (pb[1] - pa[1]) * f, 5),
            "bearing": _bearing(pa, pb) if pa != pb else None,
            "seq": seq,
            "status": status,
        }
    return None


def build_replay(
    passages: dict[str, list[Passage]],
    coords: dict[str, tuple[float, float]],
    day: date,
    interval_s: int = INTERVAL_S,
) -> dict[str, Any]:
    service_date = day.strftime("%Y%m%d")
    midnight = service_midnight(service_date)
    snapshots: list[dict[str, Any]] = []
    for t_s in range(DAY_START_S, DAY_END_S, interval_s):
        trips: dict[str, Any] = {}
        vehicles: dict[str, Any] = {}
        for trip_id, ps in passages.items():
            lag = 5 + _stable(trip_id) % 25
            v = vehicle_at(ps, coords, t_s - lag)
            if v is not None:
                vehicles[trip_id] = {"date": service_date, "t": midnight + t_s - lag, **v}
            observed = [
                [p.seq, p.stop_id, p.delay_s, p.delay_s, False]
                for p in ps
                if p.delay_s is not None and (p.actual_s() or 0) <= t_s
            ]
            # The feed drops a trip ~10 min after its last observed passage.
            last = max((p.actual_s() or 0) for p in ps)
            if observed and t_s <= last + FEED_KEEP_S:
                trips[trip_id] = {"date": service_date, "canceled": False, "stops": observed}
        snapshots.append({"t": midnight + t_s, "trips": trips, "vehicles": vehicles})
    return {
        "schema": SCHEMA,
        "service_date": day.isoformat(),
        "tz": "Europe/Dublin",
        "interval_s": interval_s,
        "trip_count": len(passages),
        "snapshots": snapshots,
    }


def write_gzip_json(doc: dict[str, Any], out: Path) -> int:
    data = json.dumps(doc, separators=(",", ":"), sort_keys=True).encode()
    blob = gzip.compress(data, compresslevel=9, mtime=0)  # mtime=0: byte-identical reruns
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(blob)
    return len(blob)


def export(
    day: date,
    pack_path: Path,
    out: Path,
    data_root: Path = Path("data"),
    synthetic: bool = False,
    interval_s: int = INTERVAL_S,
) -> dict[str, int]:
    index = load_pack(pack_path)
    sink = LocalSink(data_root)
    if synthetic:
        rows = synthetic_events(pack_path, day)
    elif sink.exists(silver_key("bus_stop_events", day)):
        rows = read_events(sink, day)
    else:
        raise FileNotFoundError(
            f"no silver bus_stop_events for {day} under {data_root}; pass --synthetic"
        )
    passages = passages_by_trip(rows, index.trip_ids)
    doc = build_replay(passages, index.coords, day, interval_s)
    size = write_gzip_json(doc, out)
    return {"trips": len(passages), "snapshots": len(doc["snapshots"]), "bytes": size}


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0] if __doc__ else None)
    p.add_argument("--day", type=date.fromisoformat, required=True, help="YYYY-MM-DD weekday")
    p.add_argument("--pack", type=Path, default=Path("app/src/data/bus-pack.json"))
    p.add_argument("--data", type=Path, default=Path("data"), help="local sink root")
    p.add_argument("--out", type=Path, default=Path("app/tests/replay/weekday.json.gz"))
    p.add_argument("--interval", type=int, default=INTERVAL_S)
    p.add_argument("--synthetic", action="store_true", help="timetable + synthetic delays")
    args = p.parse_args(argv)
    if args.day.weekday() >= 5:
        p.error(f"{args.day} is not a weekday")
    stats = export(args.day, args.pack, args.out, args.data, args.synthetic, args.interval)
    print(json.dumps(stats))


if __name__ == "__main__":
    main()

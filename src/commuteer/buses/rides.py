"""Rides recorded by the phone, matched to the bus they were on.

The app's trip recorder (TripRecorderService.java) saves the phone's position every second and
nothing else. Here each trip is compared with the collected live feed: the bus whose reported
positions stayed next to the phone, while both moved, is the one the rider was on. That gives
stop times to the second, where the feed alone only has a position every minute or so.

Car journeys, and buses missing from the feed, match nothing and are reported as such.
"""

from __future__ import annotations

import bisect
import csv
import io
import statistics
import tempfile
import zipfile
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from itertools import pairwise
from pathlib import Path

from commuteer.buses.history import (
    Fix,
    TripInfo,
    dwell_times,
    haversine_m,
    load_fixes,
    load_timetables,
    passage_times,
    service_midnight,
    timetable_keys,
)
from commuteer.collector.keys import bronze_prefix, timestamp_from_key
from commuteer.collector.storage import Sink

NEAR_M = 150  # a bus's reported position lags or drifts by up to this much at speed
MIN_NEAR_FIXES = 4  # consecutive bus reports next to the phone
MIN_RIDE_M = 700  # ... while the phone moved at least this far
MAX_PHONE_GAP_S = 20  # don't guess where the phone was across a longer gap
MAX_ACCURACY_M = 50
STOP_RADIUS_M = 50  # the phone was on the bus, so it came right up to a served stop

RIDE_COLUMNS = [
    "recording", "service_date", "trip_id", "route", "stop_id", "sequence",
    "sched_s", "passed_unix", "delay_s", "dwell_s", "match_m",
]  # fmt: skip


@dataclass(frozen=True)
class Match:
    trip_id: str
    start_date: str
    start: int  # unix time of the first and last bus report next to the phone
    end: int
    distance_m: float  # median distance between the phone and the bus


def read_trips(path: Path) -> dict[str, list[Fix]]:
    """Recordings by file name, from the zip the app shares."""
    out: dict[str, list[Fix]] = {}
    with zipfile.ZipFile(path) as z:
        for name in sorted(n for n in z.namelist() if n.endswith(".csv")):
            points: dict[int, Fix] = {}
            for r in csv.DictReader(io.TextIOWrapper(z.open(name), "utf-8")):
                try:
                    if float(r["accuracy_m"]) > MAX_ACCURACY_M:
                        continue
                    t = round(int(r["t_ms"]) / 1000)
                    points[t] = Fix("", "", "", float(r["lat"]), float(r["lon"]), t)
                except (TypeError, ValueError):
                    continue  # the last line can be cut short if the phone died
            if points:
                out[name.removesuffix(".csv")] = [points[t] for t in sorted(points)]
    return out


def feed_during(sink: Sink, start: int, end: int) -> list[bytes]:
    """Vehicle snapshots taken during a recording."""
    lo, hi = (datetime.fromtimestamp(t, UTC) for t in (start, end + 120))
    days = {lo.date() + timedelta(days=i) for i in range((hi.date() - lo.date()).days + 1)}
    keys = [k for d in sorted(days) for k in sink.list_keys(bronze_prefix("nta_vehicles", d))]
    return [sink.get(k) for k in keys if k.endswith(".gz") and lo <= timestamp_from_key(k) <= hi]


def _phone_at(phone: list[Fix], times: list[int], t: int) -> tuple[float, float] | None:
    i = bisect.bisect_left(times, t)
    if i < len(times) and times[i] == t:
        return phone[i].lat, phone[i].lon
    if i == 0 or i == len(times) or times[i] - times[i - 1] > MAX_PHONE_GAP_S:
        return None
    a, b = phone[i - 1], phone[i]
    u = (t - a.t) / (b.t - a.t)
    return a.lat + u * (b.lat - a.lat), a.lon + u * (b.lon - a.lon)


def find_rides(phone: list[Fix], buses: dict[tuple[str, str], list[Fix]]) -> list[Match]:
    """The buses the phone was on, in time order: one recording can include a change."""
    times = [f.t for f in phone]
    found: list[Match] = []
    for (trip_id, start_date), fixes in buses.items():
        run: list[tuple[int, float, float, float]] = []  # time, phone lat, phone lon, distance
        runs = [run]
        for f in fixes:
            at = _phone_at(phone, times, f.t)
            d = None if at is None else haversine_m(f.lat, f.lon, *at)
            if at is not None and d is not None and d <= NEAR_M:
                run.append((f.t, *at, d))
            elif run:
                run = []
                runs.append(run)
        for r in runs:
            moved = sum(haversine_m(a[1], a[2], b[1], b[2]) for a, b in pairwise(r))
            if len(r) >= MIN_NEAR_FIXES and moved >= MIN_RIDE_M:
                near = statistics.median(p[3] for p in r)
                found.append(Match(trip_id, start_date, r[0][0], r[-1][0], near))
    # Two buses can run together for a while: keep the longer match, then the closer one.
    found.sort(key=lambda m: (m.start - m.end, m.distance_m))
    kept: list[Match] = []
    for m in found:
        if all(m.end <= k.start or m.start >= k.end for k in kept):
            kept.append(m)
    return sorted(kept, key=lambda m: m.start)


def ride_rows(name: str, phone: list[Fix], ride: Match, info: TripInfo) -> list[dict[str, object]]:
    """When the bus passed each stop while the phone was on it."""
    on_board = [f for f in phone if ride.start <= f.t <= ride.end]
    passed = passage_times(on_board, info.stops, STOP_RADIUS_M)
    dwell = dwell_times(on_board, info.stops, passed)
    midnight = service_midnight(ride.start_date)
    return [
        {
            "recording": name,
            "service_date": ride.start_date,
            "trip_id": ride.trip_id,
            "route": info.route,
            "stop_id": stop.stop_id,
            "sequence": stop.sequence,
            "sched_s": stop.sched_s,
            "passed_unix": round(t),
            "delay_s": round(t) - midnight - stop.sched_s,
            "dwell_s": d,
            "match_m": round(ride.distance_m),
        }
        for stop, t, d in zip(info.stops, passed, dwell, strict=True)
        if t is not None
    ]


def export_rides(trips_zip: Path, sink: Sink, out: Path) -> list[str]:
    """Match every recording, write the stop times to `out`; one summary line per recording."""
    lines: list[str] = []
    rows: list[dict[str, object]] = []
    with tempfile.TemporaryDirectory() as tmp:

        def timetables(day: date) -> Iterator[Path]:
            for key in timetable_keys(sink, day):
                path = Path(tmp) / key.replace("/", "_").replace("=", "-")
                if not path.exists():
                    path.write_bytes(sink.get(key))
                yield path

        for name, phone in read_trips(trips_zip).items():
            rides = find_rides(phone, load_fixes(feed_during(sink, phone[0].t, phone[-1].t)))
            if not rides:
                lines.append(f"{name}: no bus matched ({len(phone)} s recorded)")
            for ride in rides:
                day = datetime.strptime(ride.start_date, "%Y%m%d").date()
                info = load_timetables(timetables(day), {ride.trip_id}).get(ride.trip_id)
                if info is None:
                    lines.append(f"{name}: bus {ride.trip_id}, not in any timetable snapshot")
                    continue
                new = ride_rows(name, phone, ride, info)
                rows += new
                lines.append(
                    f"{name}: {info.route}, {len(new)} stops, {(ride.end - ride.start) // 60} min"
                )
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("w", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, fieldnames=RIDE_COLUMNS)
        writer.writeheader()
        writer.writerows(rows)
    return lines

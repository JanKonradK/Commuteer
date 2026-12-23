"""Actual bus stop times, reconstructed from GPS positions.

TFI's live feed only *predicts* delays, and its predictions far from the start
of a route are poor. The vehicle-position feed, though, says where every bus
was, minute by minute. From that we work out when each bus really passed each
stop: the ground truth a bus delay model needs.

Method: for each trip, take its time-stamped positions in order. For each stop
(in route order), project the stop onto every segment between consecutive GPS
fixes after the previous stop's match, and take the closest approach. The
passage time is interpolated along that segment. Stops the bus never came
within MATCH_RADIUS_M of are left unknown rather than guessed.

The output has the same columns as the train stop table, so the train model's
pipeline (`commuteer.delays`) trains on buses unchanged.
"""

from __future__ import annotations

import bisect
import csv
import gzip
import io
import math
import struct
import sys
import zipfile
from collections import defaultdict
from collections.abc import Iterable, Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

from commuteer.buses.gtfsrt import _int, _msg, _str, parse_fields
from commuteer.collector.keys import bronze_prefix, timestamp_from_key
from commuteer.collector.storage import Sink


def _last_sunday(year: int, month: int) -> date:
    d = date(year, month + 1, 1) - timedelta(days=1) if month < 12 else date(year, 12, 31)
    return d - timedelta(days=(d.weekday() + 1) % 7)


def ireland_offset_s(utc: datetime) -> int:
    """Irish summer time (UTC+1) runs from the last Sunday of March to the last Sunday of
    October, 01:00 UTC each. Computed directly: Lambda images may lack time-zone data."""
    start = datetime.combine(_last_sunday(utc.year, 3), datetime.min.time(), UTC) + timedelta(
        hours=1
    )
    end = datetime.combine(_last_sunday(utc.year, 10), datetime.min.time(), UTC) + timedelta(
        hours=1
    )
    return 3600 if start <= utc < end else 0


def ireland_time(unix: float) -> datetime:
    utc = datetime.fromtimestamp(unix, UTC)
    return (utc + timedelta(seconds=ireland_offset_s(utc))).replace(tzinfo=None)


MATCH_RADIUS_M = 300
MISSING_TRIPS_OK = 0.05  # a few trips are never in any timetable (extras, bad IDs)
EARTH_M = 6_371_000


@dataclass(frozen=True, slots=True)  # millions are held at once
class Fix:
    trip_id: str
    start_date: str
    route_id: str
    lat: float
    lon: float
    t: int  # unix seconds (GPS timestamp)


def _float(f: dict[int, list[int | bytes]], n: int) -> float | None:
    v = f.get(n)
    if not v or not isinstance(v[0], int):
        return None
    return float(struct.unpack("<f", v[0].to_bytes(4, "little"))[0])


def decode_vehicles(feed: bytes) -> list[Fix]:
    """GTFS-Realtime VehiclePositions -> fixes (FeedEntity.vehicle = field 4)."""
    fixes: list[Fix] = []
    for raw in parse_fields(feed).get(2, []):
        assert isinstance(raw, bytes)
        vp = _msg(parse_fields(raw), 4)
        if vp is None:
            continue
        trip, pos = _msg(vp, 1) or {}, _msg(vp, 2) or {}
        lat, lon, t = _float(pos, 1), _float(pos, 2), _int(vp, 5)
        trip_id = _str(trip, 1)
        if trip_id and lat is not None and lon is not None and t:
            # The same few thousand strings repeat in every snapshot: keep one copy of each.
            trip_id, start, route = map(sys.intern, (trip_id, _str(trip, 3), _str(trip, 5)))
            fixes.append(Fix(trip_id, start, route, lat, lon, t))
    return fixes


def load_fixes(
    blobs: Iterable[bytes], start_date: str | None = None
) -> dict[tuple[str, str], list[Fix]]:
    """Fixes per (trip_id, start_date), time-ordered, duplicates (same GPS time) removed."""
    by_trip: dict[tuple[str, str], dict[int, Fix]] = defaultdict(dict)
    for blob in blobs:
        for fix in decode_vehicles(gzip.decompress(blob)):
            if start_date is None or fix.start_date == start_date:
                by_trip[(fix.trip_id, fix.start_date)][fix.t] = fix
    return {k: [v[t] for t in sorted(v)] for k, v in by_trip.items()}


@dataclass(frozen=True)
class StopTime:
    stop_id: str
    sequence: int
    sched_s: int  # departure, seconds since the service day's midnight (can exceed 24 h)
    lat: float
    lon: float


@dataclass(frozen=True)
class TripInfo:
    route: str  # e.g. "466 > Cavan"
    stops: list[StopTime]


def _hms(text: str) -> int:
    h, m, s = text.split(":")
    return int(h) * 3600 + int(m) * 60 + int(s)


def load_timetable(gtfs_zip: Path, trip_ids: set[str]) -> dict[str, TripInfo]:
    """Scheduled stops for the given trips (streams stop_times, so memory stays small)."""
    with zipfile.ZipFile(gtfs_zip) as z:

        def rows(name: str) -> Iterator[dict[str, str]]:
            yield from csv.DictReader(io.TextIOWrapper(z.open(name), "utf-8-sig"))

        trips = {t["trip_id"]: t for t in rows("trips.txt") if t["trip_id"] in trip_ids}
        routes = {r["route_id"]: r["route_short_name"] for r in rows("routes.txt")}
        calls: dict[str, list[tuple[int, str, int]]] = defaultdict(list)
        for st in rows("stop_times.txt"):
            if st["trip_id"] in trips:
                calls[st["trip_id"]].append(
                    (int(st["stop_sequence"]), st["stop_id"], _hms(st["departure_time"]))
                )
        needed = {stop for c in calls.values() for _, stop, _ in c}
        coords = {
            s["stop_id"]: (float(s["stop_lat"]), float(s["stop_lon"]))
            for s in rows("stops.txt")
            if s["stop_id"] in needed
        }
    out = {}
    for tid, c in calls.items():
        t = trips[tid]
        stops = [
            StopTime(stop, seq, sched, *coords[stop])
            for seq, stop, sched in sorted(c)
            if stop in coords
        ]
        out[tid] = TripInfo(f"{routes.get(t['route_id'], '?')} > {t['trip_headsign']}", stops)
    return out


def load_timetables(zips: Iterable[Path], trip_ids: set[str]) -> dict[str, TripInfo]:
    """Look each trip up in the first timetable that has it, opening later ones only if needed.

    TFI sometimes renumbers every trip. On such a day the feed's trips are split between
    the snapshots taken before and after the change."""
    found: dict[str, TripInfo] = {}
    for path in zips:
        missing = trip_ids - found.keys()
        if len(missing) <= MISSING_TRIPS_OK * len(trip_ids):
            break
        found |= load_timetable(path, missing)
    return found


def timetable_keys(sink: Sink, day: date) -> list[str]:
    """Timetable snapshots to try for a service day: the one in force, the next, the previous."""
    dated = sorted(
        (d, k)
        for k in sink.list_keys("bronze/gtfs_static/")
        if k.endswith(".zip") and (d := _key_date(k)) is not None
    )
    upto = [k for d, k in dated if d <= day]
    after = [k for d, k in dated if d > day]
    return upto[-1:] + after[:1] + upto[-2:-1]


def _xy(lat: float, lon: float, lat0: float) -> tuple[float, float]:
    """Local flat-earth metres (fine over a few km)."""
    return (
        math.radians(lon) * EARTH_M * math.cos(math.radians(lat0)),
        math.radians(lat) * EARTH_M,
    )


def passage_times(
    fixes: list[Fix], stops: list[StopTime], radius_m: float = MATCH_RADIUS_M
) -> list[float | None]:
    """When the bus passed each stop (unix seconds), or None if it never came close."""
    if len(fixes) < 2:
        return [None] * len(stops)
    lat0 = fixes[0].lat
    pts = [(*_xy(f.lat, f.lon, lat0), f.t) for f in fixes]
    out: list[float | None] = []
    seg_from = 0  # stops are visited in order: never match a segment before the last match
    for stop in stops:
        sx, sy = _xy(stop.lat, stop.lon, lat0)
        best: tuple[float, float, int] | None = None  # distance, time, segment
        for i in range(seg_from, len(pts) - 1):
            (x1, y1, t1), (x2, y2, t2) = pts[i], pts[i + 1]
            dx, dy = x2 - x1, y2 - y1
            length2 = dx * dx + dy * dy
            u = (
                0.0
                if length2 == 0
                else max(0.0, min(1.0, ((sx - x1) * dx + (sy - y1) * dy) / length2))
            )
            d = math.hypot(x1 + u * dx - sx, y1 + u * dy - sy)
            if best is None or d < best[0]:
                best = (d, t1 + u * (t2 - t1), i)
            elif best[0] < radius_m and d > best[0] + 2 * radius_m:
                break  # passed the stop and moved well away: stop searching
        if best is not None and best[0] <= radius_m:
            out.append(best[1])
            seg_from = best[2]
        else:
            out.append(None)
    return out


DWELL_RADIUS_M = 50
DWELL_WINDOW_S = 600


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = (
        math.sin((p2 - p1) / 2) ** 2
        + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2
    )
    return 2 * EARTH_M * math.asin(min(1.0, math.sqrt(a)))


def dwell_times(
    fixes: list[Fix], stops: list[StopTime], passages: list[float | None]
) -> list[float | None]:
    """Seconds the bus was seen standing near each stop (a lower bound: fixes are ~30 s apart).

    The span between the first and last GPS fix within DWELL_RADIUS_M of the stop, among
    fixes close in time to the matched passage. None when no fix came that close."""
    ts = [f.t for f in fixes]  # fixes are time-ordered
    out: list[float | None] = []
    for stop, passed in zip(stops, passages, strict=True):
        if passed is None:
            out.append(None)
            continue
        lo = bisect.bisect_left(ts, passed - DWELL_WINDOW_S)
        hi = bisect.bisect_right(ts, passed + DWELL_WINDOW_S)
        near = [
            f.t
            for f in fixes[lo:hi]
            if haversine_m(f.lat, f.lon, stop.lat, stop.lon) <= DWELL_RADIUS_M
        ]
        out.append(float(max(near) - min(near)) if near else None)
    return out


def service_midnight(start_date: str) -> int:
    """Unix time of Irish local midnight at the start of a GTFS service date (YYYYMMDD).

    (GTFS times count from "noon minus 12 h", which equals midnight except on the
    two clock-change days; the difference there is accepted.)"""
    d = datetime(int(start_date[:4]), int(start_date[4:6]), int(start_date[6:]), tzinfo=UTC)
    return int(d.timestamp()) - ireland_offset_s(d)


def stop_events(
    fixes: dict[tuple[str, str], list[Fix]], timetable: dict[str, TripInfo]
) -> list[dict[str, object]]:
    """Rows in the train stop-table schema (see commuteer.delays.dataset)."""
    rows: list[dict[str, object]] = []
    for (trip_id, start_date), trip_fixes in fixes.items():
        info = timetable.get(trip_id)
        if info is None or not start_date:
            continue
        midnight = service_midnight(start_date)
        times = passage_times(trip_fixes, info.stops)
        dwells = dwell_times(trip_fixes, info.stops, times)
        last = len(info.stops) - 1
        for i, (stop, t) in enumerate(zip(info.stops, times, strict=True)):
            delay = None if t is None else (t - midnight - stop.sched_s) / 60
            prev = info.stops[i - 1] if i else None
            rows.append(
                {
                    "service_date": date(
                        int(start_date[:4]), int(start_date[4:6]), int(start_date[6:])
                    ),
                    "train_code": trip_id,  # column names shared with the train pipeline
                    "route": info.route,
                    "station": stop.stop_id,
                    "loc_order": stop.sequence,
                    "loc_type": "O" if i == 0 else "D" if i == last else "S",
                    "sched_arr_s": float(stop.sched_s),
                    "sched_dep_s": float(stop.sched_s),
                    "arr_delay_min": delay,
                    "dep_delay_min": delay,
                    # Distance from the previous stop (straight line), for segment speeds.
                    "dist_m": (
                        None
                        if prev is None
                        else round(haversine_m(prev.lat, prev.lon, stop.lat, stop.lon), 1)
                    ),
                    "dwell_s": dwells[i],
                }
            )
    return rows


def snapshot_keys(sink: Sink, source: str, day: date) -> list[str]:
    """Snapshots for a service day: its UTC date plus the early hours of the next."""
    end = datetime.combine(day + timedelta(days=1), datetime.min.time(), UTC) + LATE_BUSES
    keys: list[str] = []
    for d in (day, day + timedelta(days=1)):
        keys += sink.list_keys(bronze_prefix(source, d))
    return [k for k in keys if k.endswith(".gz") and timestamp_from_key(k) < end]


def read_all(sink: Sink, keys: list[str], at_once: int = 32) -> Iterator[bytes]:
    """Objects in order, fetched a batch at a time in parallel (one by one takes minutes on S3)."""
    with ThreadPoolExecutor(max_workers=at_once) as pool:
        for i in range(0, len(keys), at_once):
            yield from pool.map(sink.get, keys[i : i + at_once])


LATE_BUSES = timedelta(hours=6)  # when the last buses of a service day have finished
LEAD_TARGETS_MIN = (5, 10, 20, 30, 45, 60)  # report buckets
MAX_LEAD_MIN = 65  # furthest ahead (by TFI's own estimate) that a row looks
# Take the live predictions every 13 minutes. Moments must be picked by the clock, never by
# when the bus really arrived (see `prediction_examples`); 13 shares no factor with 60, so
# the samples don't line up with timetables that repeat every 10, 15 or 30 minutes.
SAMPLE_EVERY_S = 13 * 60
# A passage is interpolated between two GPS fixes, so it's only known once the later one is in.
GPS_KNOWN_AFTER_S = 60


@dataclass(frozen=True)
class Observed:
    seq: int
    stop_id: str
    sched_s: float  # seconds since service-day midnight
    time: float  # actual unix time the bus passed
    delay_min: float


def observed_by_trip(events: list[dict[str, object]]) -> dict[str, list[Observed]]:
    out: dict[str, list[Observed]] = defaultdict(list)
    for r in events:
        delay, sd, sched = r["arr_delay_min"], r["service_date"], r["sched_arr_s"]
        if not isinstance(delay, float) or not isinstance(sd, date) or not isinstance(sched, float):
            continue
        t = service_midnight(sd.strftime("%Y%m%d")) + sched + delay * 60
        out[str(r["train_code"])].append(
            Observed(int(str(r["loc_order"])), str(r["station"]), sched, t, delay)
        )
    for v in out.values():
        v.sort(key=lambda o: o.seq)
    return out


def prediction_examples(
    snapshots: Iterable[tuple[datetime, bytes]],
    events: list[dict[str, object]],
    leads_min: tuple[float, ...] = LEAD_TARGETS_MIN,
) -> Iterator[dict[str, object]]:
    """Live predictions paired with what actually happened: training rows for the bus model.

    One row per snapshot, bus on the road and stop still ahead of it that TFI expects within
    MAX_LEAD_MIN. Which rows exist must depend only on what was known at that moment. (An
    earlier version kept the snapshots closest to 5, 10, 20... minutes before the *actual*
    arrival. The timetabled lead then gave the answer away: a model only had to round TFI's
    arrival to that grid, and scored about twice as well as it could in real use.)

    Rows include:
      - "tfi": TFI's predicted delay at the stop (GTFS-RT propagation rule);
      - "gps_delay": the bus's last delay measured from GPS, and its trend;
      - "actual": the delay the bus really had there.
    """
    from commuteer.buses.gtfsrt import decode_trip_updates

    observed = observed_by_trip(events)
    # When each trip was first and last seen. Before the first, GPS hasn't seen the bus;
    # from the last on, every stop is behind it. Either way the trip can't give a row,
    # and at any moment most of a day's ~10k trips are one or the other.
    span = {t: (min(o.time for o in obs), max(o.time for o in obs)) for t, obs in observed.items()}
    for taken_at, blob in snapshots:
        now = taken_at.timestamp()
        local = ireland_time(now)
        _, trips = decode_trip_updates(gzip.decompress(blob))
        for trip_id, obs in observed.items():
            first_seen, last_seen = span[trip_id]
            if now < first_seen or now >= last_seen:
                continue
            tu = trips.get(trip_id)
            passed = [o for o in obs if o.time <= now - GPS_KNOWN_AFTER_S]
            if tu is None or not passed:
                continue  # only buses already on the road: GPS has seen them
            last = passed[-1]
            trend = last.delay_min - passed[-2].delay_min if len(passed) > 1 else 0.0
            for target in obs:
                if target.time <= now:
                    continue
                tfi = None
                for u in tu.stops:  # latest update at or before this stop
                    if u.stop_sequence is None or u.stop_sequence > target.seq:
                        break
                    v = u.arrival_delay_s if u.arrival_delay_s is not None else u.departure_delay_s
                    if v is not None:
                        tfi = v / 60
                if tfi is None:
                    continue
                sched_lead = (target.time - target.delay_min * 60 - now) / 60
                expected_lead = sched_lead + tfi
                if expected_lead > MAX_LEAD_MIN:
                    continue
                yield {
                    "service_date": local.date().isoformat(),
                    "trip": trip_id,
                    "route": tu.route_id,
                    "from_stop": last.stop_id,
                    "to_stop": target.stop_id,
                    # Report bucket: how far ahead TFI said the bus was.
                    "lead_target_min": min(leads_min, key=lambda g: abs(g - expected_lead)),
                    # Reporting only: uses the actual arrival, unknown when predicting.
                    "lead_min": (target.time - now) / 60,
                    # Known at prediction time:
                    "sched_lead_min": sched_lead,
                    "since_last_stop_min": (now - last.time) / 60,
                    "stops_ahead": target.seq - last.seq,
                    "remaining_sched_min": (target.sched_s - last.sched_s) / 60,
                    "hour": local.hour + local.minute / 60,
                    "weekday": local.weekday(),
                    "tfi": tfi,
                    "gps_delay": last.delay_min,
                    "gps_trend": trend,
                    "actual": target.delay_min,
                }


EVENT_COLUMNS = [
    "service_date", "train_code", "route", "station", "loc_order", "loc_type",
    "sched_arr_s", "sched_dep_s", "arr_delay_min", "dep_delay_min", "dist_m", "dwell_s",
]  # fmt: skip


def to_csv_gz(rows: list[dict[str, object]], columns: list[str]) -> bytes:
    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=columns, extrasaction="ignore")
    writer.writeheader()
    writer.writerows(rows)
    return gzip.compress(buf.getvalue().encode(), mtime=0)


class CsvGz:
    """A gzipped CSV written a row at a time: a day of examples is too big to hold as rows."""

    def __init__(self) -> None:
        self._raw = io.BytesIO()
        self._text = io.TextIOWrapper(
            gzip.GzipFile(fileobj=self._raw, mode="wb", mtime=0), "utf-8", newline=""
        )
        self._writer: csv.DictWriter[str] | None = None
        self.rows = 0

    def add(self, row: dict[str, object]) -> None:
        if self._writer is None:
            self._writer = csv.DictWriter(self._text, fieldnames=list(row))
            self._writer.writeheader()
        self._writer.writerow(row)
        self.rows += 1

    def finish(self) -> bytes:
        self._text.close()
        return self._raw.getvalue()


def silver_key(kind: str, day: date) -> str:
    return f"silver/{kind}/date={day.isoformat()}/{kind}.csv.gz"


WINDOW_DAYS = 28


def _key_date(key: str) -> date | None:
    for part in key.split("/"):
        if part.startswith("date="):
            try:
                return date.fromisoformat(part[5:])
            except ValueError:
                return None
    return None


def silver_window_keys(
    sink: Sink, kind: str, end: date | None = None, days: int = WINDOW_DAYS
) -> list[str]:
    """Silver files of `kind` for the `days` service days ending at `end` (default: newest)."""
    dated = [
        (d, k)
        for k in sink.list_keys(f"silver/{kind}/")
        if k.endswith(".csv.gz") and (d := _key_date(k)) is not None
    ]
    if not dated:
        return []
    last = end or max(d for d, _ in dated)
    first = last - timedelta(days=days - 1)
    return [k for d, k in sorted(dated) if first <= d <= last]


def read_csv_gz(blob: bytes) -> list[dict[str, str]]:
    with gzip.open(io.BytesIO(blob), "rt", newline="") as fh:
        return list(csv.DictReader(fh))


def iter_silver(sink: Sink, keys: Iterable[str]) -> Iterator[list[dict[str, str]]]:
    """One batch of rows per silver file (one service day each), read lazily."""
    for key in keys:
        yield read_csv_gz(sink.get(key))


def keys_while_buses_run(keys: list[str], events: list[dict[str, object]]) -> list[str]:
    """Snapshot keys from the day's first observed stop passage up to (not including) its last.

    Earlier snapshots can't give a training row (GPS hasn't seen any bus yet), nor can
    later ones (every stop is behind every bus). A day's listing spans two UTC dates, so
    this skips most of the decoding, the job's slowest step, and the S3 reads with it.
    """
    seen = [o.time for obs in observed_by_trip(events).values() for o in obs]
    if not seen:
        return []
    first, last = min(seen), max(seen)
    return [k for k in keys if first <= timestamp_from_key(k).timestamp() < last]


def every(keys: list[str], step_s: int = SAMPLE_EVERY_S) -> list[str]:
    """The first snapshot in each `step_s` slot of the clock (keys are time-ordered)."""
    out: dict[int, str] = {}
    for k in keys:
        out.setdefault(int(timestamp_from_key(k).timestamp()) // step_s, k)
    return list(out.values())


def build_day(sink: Sink, day: date, gtfs_zips: Iterable[Path]) -> dict[str, int]:
    """One service day of bus history: actual stop times + scored live predictions."""
    from commuteer.buses.bands import DayCounts, counts_blob, counts_key

    vehicles = read_all(sink, snapshot_keys(sink, "nta_vehicles", day))
    fixes = load_fixes(vehicles, day.strftime("%Y%m%d"))
    timetable = load_timetables(gtfs_zips, {trip for trip, _ in fixes})
    stats = {
        "trips": len(fixes),
        "trips_in_timetable": sum(1 for trip, _ in fixes if trip in timetable),
    }
    events = stop_events(fixes, timetable)
    del fixes, timetable  # hundreds of MB, not needed again
    sink.put(silver_key("bus_stop_events", day), to_csv_gz(events, EVENT_COLUMNS))
    stats["stop_times"] = sum(1 for e in events if e["arr_delay_min"] is not None)

    keys = every(keys_while_buses_run(snapshot_keys(sink, "nta_trip_updates", day), events))
    taken = (timestamp_from_key(key) for key in keys)
    table, counts = CsvGz(), DayCounts()
    for row in prediction_examples(zip(taken, read_all(sink, keys), strict=True), events):
        table.add(row)
        counts.add(row)
    if table.rows:
        sink.put(silver_key("bus_examples", day), table.finish())
        sink.put(counts_key(day), counts_blob(counts))
    return stats | {"examples": table.rows}

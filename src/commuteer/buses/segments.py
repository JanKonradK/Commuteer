"""Empirical running times between consecutive stops, from GPS-derived stop times.

For every route x consecutive stop pair x time-of-day period: median and 80th
percentile running seconds, median dwell at the departure stop, and median speed.
Input is the silver `bus_stop_events` table written by `commuteer.buses.history`.

JSON layout (compact arrays keep the file small enough to ship to phones):

    routes[route]["FROM>TO"][period] = [p50_s, p80_s, dwell_p50_s | null, speed_p50_kmh | null, n]

`period` is one of bands.PERIODS or "all" (every period together).
"""

from __future__ import annotations

from array import array
from collections import defaultdict
from collections.abc import Iterable, Mapping
from datetime import UTC, date, datetime
from typing import Any

from commuteer.buses.bands import ALL, PERIODS, WINDOW_DAYS, period_of, quantile_sorted
from commuteer.buses.history import ireland_time, service_midnight

FORMAT = "commuteer-bus-segments/1"
FIELDS = ["p50_s", "p80_s", "dwell_p50_s", "speed_p50_kmh", "n"]
SEGMENT_MIN_N = 5  # fewer traversals than this: left out (the app uses the timetable)
MAX_RUN_S = 3600  # longer than an hour between consecutive stops: a matching error
MAX_SPEED_KMH = 120  # straight-line speeds above this are matching errors


def _route(name: str) -> str:
    """'120 > Edenderry' -> '120'."""
    return name.split(" > ")[0].strip()


def _float(v: str | None) -> float | None:
    if v is None or v == "":
        return None
    try:
        return float(v)
    except ValueError:
        return None


# (route, from_stop, to_stop, period) -> (running s, dwell s, speed km/h)
_Acc = dict[tuple[str, str, str, str], tuple[array[float], array[float], array[float]]]


def _add(
    acc: _Acc, key: tuple[str, str, str, str], run: float, dwell: float | None, kmh: float | None
) -> None:
    a = acc.get(key)
    if a is None:
        a = acc[key] = (array("f"), array("f"), array("f"))
    a[0].append(run)
    if dwell is not None:
        a[1].append(dwell)
    if kmh is not None:
        a[2].append(kmh)


def _trip_pairs(
    rows: list[Mapping[str, str]],
) -> Iterable[tuple[str, str, str, float, float, float | None, float | None]]:
    """(route, from, to, departure unix, running s, dwell s, km/h) for one trip's stop rows."""
    rows = sorted(rows, key=lambda r: int(r["loc_order"]))
    midnight = service_midnight(rows[0]["service_date"].replace("-", ""))
    times: list[float | None] = []
    for r in rows:
        sched, delay = _float(r.get("sched_arr_s")), _float(r.get("arr_delay_min"))
        times.append(None if sched is None or delay is None else midnight + sched + delay * 60)
    for i in range(len(rows) - 1):
        a, b, ta, tb = rows[i], rows[i + 1], times[i], times[i + 1]
        if ta is None or tb is None:
            continue
        run = tb - ta
        if not 0 < run <= MAX_RUN_S:
            continue
        dist = _float(b.get("dist_m"))
        kmh = None if dist is None else dist / run * 3.6
        if kmh is not None and kmh > MAX_SPEED_KMH:
            continue
        yield _route(a["route"]), a["station"], b["station"], ta, run, _float(a.get("dwell_s")), kmh


def _stats(a: tuple[array[float], array[float], array[float]]) -> list[float | int | None]:
    run, dwell, kmh = sorted(a[0]), sorted(a[1]), sorted(a[2])
    return [
        round(quantile_sorted(run, 0.5), 1),
        round(quantile_sorted(run, 0.8), 1),
        round(quantile_sorted(dwell, 0.5), 1) if dwell else None,
        round(quantile_sorted(kmh, 0.5), 1) if kmh else None,
        len(run),
    ]


def build_segments(
    batches: Iterable[Iterable[Mapping[str, str]]],
    *,
    min_n: int = SEGMENT_MIN_N,
    generated: datetime | None = None,
) -> dict[str, Any]:
    """Segment table from silver bus_stop_events rows, one batch per file (service day)."""
    acc: _Acc = {}
    days: set[str] = set()
    pairs = 0
    for batch in batches:
        trips: dict[tuple[str, str], list[Mapping[str, str]]] = defaultdict(list)
        for r in batch:
            if r.get("loc_order") and r.get("service_date"):
                trips[(r["service_date"], r["train_code"])].append(r)
        for (day, _), rows in trips.items():
            for route, a, b, t, run, dwell, kmh in _trip_pairs(rows):
                local = ireland_time(t)
                period = period_of(local.hour + local.minute / 60, local.weekday())
                _add(acc, (route, a, b, ALL), run, dwell, kmh)
                _add(acc, (route, a, b, period), run, dwell, kmh)
                days.add(day)
                pairs += 1

    routes: dict[str, dict[str, dict[str, list[float | int | None]]]] = {}
    for (route, a, b, period), values in sorted(acc.items()):
        if len(values[0]) < min_n:
            continue
        routes.setdefault(route, {}).setdefault(f"{a}>{b}", {})[period] = _stats(values)
    return {
        "format": FORMAT,
        "generated": (generated or datetime.now(UTC)).isoformat(timespec="seconds"),
        "days": len(days),
        "rows": pairs,
        "fields": FIELDS,
        "periods": [ALL, *PERIODS],
        "routes": routes,
    }


def segments_from_sink(
    sink: Any, end: date | None = None, *, window_days: int = WINDOW_DAYS, **kw: Any
) -> dict[str, Any]:
    from commuteer.buses.history import iter_silver, silver_window_keys

    keys = silver_window_keys(sink, "bus_stop_events", end, window_days)
    return build_segments(iter_silver(sink, keys), **kw)

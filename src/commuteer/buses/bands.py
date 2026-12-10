"""Empirical delay quantiles per lead-time bucket, so the app can say
"80% chance the bus arrives between 17:42 and 17:51" without running a model.

"live" = error of TFI's live prediction (actual - tfi); "timetable" = delay vs
timetable, used when there is no live info for the trip.

Bands come from a rolling window of the last WINDOW_DAYS service days of silver
history, stratified by time of day. Each route gets its own bands, shrunk towards
the global ones in proportion to how little data it has:

    q_route' = w * q_route + (1 - w) * q_global,   w = n / (n + SHRINK_K)

The app looks up route/period -> route ("all") -> global period -> global buckets.

    uv run commuteer-buses bands --data data --out app/src/model/bus-bands.json
"""

from __future__ import annotations

import json
import math
from array import array
from collections import defaultdict
from collections.abc import Iterable, Mapping, Sequence
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

FORMAT = "commuteer-bus-bands/2"
PROBS = [0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95]
EDGES = [5, 10, 20, 30, 45, None]  # bucket upper bounds on sched_lead_min; None = open
ROUTE_MIN_ROWS = 200  # a route is exported only with at least this many rows in the window
ROUTE_BUCKET_MIN_ROWS = 20  # below this a route bucket is left out (client falls back)
SHRINK_K = 400
MIN_DAY_ROWS = 500  # partial collection days (outages) are dropped
WINDOW_DAYS = 28
ALL = "all"
PERIODS = ["am_peak", "midday", "pm_peak", "evening", "weekend"]


def period_of(hour: float, weekday: int) -> str:
    """Time-of-day band for a local (Irish) hour and weekday (Monday = 0)."""
    if weekday >= 5:
        return "weekend"
    if 7 <= hour < 10:
        return "am_peak"
    if 10 <= hour < 16:
        return "midday"
    if 16 <= hour < 19:
        return "pm_peak"
    return "evening"


def route_short_name(route_id: str) -> str:
    """GTFS-RT route ids look like '03C 126 e a': the short name is the second token."""
    parts = route_id.split()
    return parts[1] if len(parts) >= 2 else route_id.strip()


def _bucket(lead: float) -> int:
    return next(i for i, e in enumerate(EDGES) if e is None or lead < e)


def quantile_sorted(xs: Sequence[float], p: float) -> float:
    """Linear interpolation on sorted data, same as numpy's default."""
    k = p * (len(xs) - 1)
    lo, hi = math.floor(k), math.ceil(k)
    return xs[lo] + (xs[hi] - xs[lo]) * (k - lo)


def _quantiles(xs: Iterable[float]) -> list[float]:
    s = sorted(xs)
    return [round(quantile_sorted(s, p), 2) for p in PROBS]


def _shrink(route: list[float], glob: list[float], n: int) -> list[float]:
    w = n / (n + SHRINK_K)
    return [round(w * r + (1 - w) * g, 2) for r, g in zip(route, glob, strict=True)]


# (route, period, bucket) -> (live residuals, timetable delays); "" = all routes.
_Acc = dict[tuple[str, str, int], tuple[array[float], array[float]]]


def _parse(r: Mapping[str, str]) -> tuple[str, str | None, int, float, float] | None:
    try:
        bucket = _bucket(float(r["sched_lead_min"]))
        actual = float(r["actual"])
        live = actual - float(r["tfi"])
    except (ValueError, KeyError, TypeError):
        return None  # missing tfi/actual
    try:
        period: str | None = period_of(float(r["hour"]), int(float(r["weekday"])))
    except (ValueError, KeyError, TypeError):
        period = None
    return route_short_name(r.get("route") or ""), period, bucket, live, actual


def _add(acc: _Acc, key: tuple[str, str, int], live: float, tt: float) -> None:
    a = acc.get(key)
    if a is None:
        a = acc[key] = (array("f"), array("f"))
    a[0].append(live)
    a[1].append(tt)


def _bucket_json(edge: int | None, live: Sequence[float], tt: Sequence[float]) -> dict[str, Any]:
    return {
        "maxLeadMin": edge,
        "live": _quantiles(live),
        "timetable": _quantiles(tt),
        "n": len(live),
    }


def _global_buckets(acc: _Acc, period: str) -> dict[int, dict[str, Any]]:
    out = {}
    for i, edge in enumerate(EDGES):
        a = acc.get(("", period, i))
        if a and len(a[0]):
            out[i] = _bucket_json(edge, a[0], a[1])
    return out


def _route_buckets(
    acc: _Acc, route: str, period: str, glob: dict[int, dict[str, Any]]
) -> list[dict[str, Any]]:
    out = []
    for i, edge in enumerate(EDGES):
        a = acc.get((route, period, i))
        if a is None or len(a[0]) < ROUTE_BUCKET_MIN_ROWS or i not in glob:
            continue
        b = _bucket_json(edge, a[0], a[1])
        g = glob[i]
        b["live"] = _shrink(b["live"], g["live"], b["n"])
        b["timetable"] = _shrink(b["timetable"], g["timetable"], b["n"])
        out.append(b)
    return out


def build_bands(
    batches: Iterable[Iterable[Mapping[str, str]]],
    *,
    min_day_rows: int = MIN_DAY_ROWS,
    route_min_rows: int = ROUTE_MIN_ROWS,
    generated: datetime | None = None,
) -> dict[str, Any]:
    """Bands from silver bus_examples rows, one batch per file (each a service day).

    Days with fewer than `min_day_rows` usable rows are dropped as incomplete."""
    acc: _Acc = {}
    route_rows: dict[str, int] = defaultdict(int)
    days: set[str] = set()
    total = 0
    for batch in batches:
        by_day: dict[str, list[tuple[str, str | None, int, float, float]]] = defaultdict(list)
        for r in batch:
            row = _parse(r)
            if row is not None:
                by_day[r.get("service_date", "")].append(row)
        for day, rows in by_day.items():
            if len(rows) < min_day_rows:
                continue
            days.add(day)
            total += len(rows)
            for route, period, bucket, live, tt in rows:
                route_rows[route] += 1
                for p in (ALL, period) if period else (ALL,):
                    _add(acc, ("", p, bucket), live, tt)
                    _add(acc, (route, p, bucket), live, tt)

    glob = {p: _global_buckets(acc, p) for p in [ALL, *PERIODS]}
    routes: dict[str, dict[str, list[dict[str, Any]]]] = {}
    for route in sorted(route_rows):
        if not route or route_rows[route] < route_min_rows:
            continue
        entry = {p: _route_buckets(acc, route, p, glob[p]) for p in [ALL, *PERIODS]}
        routes[route] = {p: b for p, b in entry.items() if b or p == ALL}
    return {
        "format": FORMAT,
        "generated": (generated or datetime.now(UTC)).isoformat(timespec="seconds"),
        "days": len(days),
        "first_day": min(days) if days else None,
        "last_day": max(days) if days else None,
        "rows": total,
        "probs": PROBS,
        "shrink_k": SHRINK_K,
        "period_hours": {
            "am_peak": [7, 10],
            "midday": [10, 16],
            "pm_peak": [16, 19],
            "evening": [19, 7],
            "weekend": None,
        },
        "buckets": list(glob[ALL].values()),
        "periods": {p: list(glob[p].values()) for p in PERIODS},
        "routes": routes,
    }


def bands_from_sink(
    sink: Any, end: date | None = None, *, window_days: int = WINDOW_DAYS, **kw: Any
) -> dict[str, Any]:
    from commuteer.buses.history import iter_silver, silver_window_keys

    keys = silver_window_keys(sink, "bus_examples", end, window_days)
    return build_bands(iter_silver(sink, keys), **kw)


def export_bands(data: Path, out: Path, **kw: Any) -> dict[str, Any]:
    from commuteer.collector.storage import LocalSink

    bands = bands_from_sink(LocalSink(data), **kw)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(bands, indent=1), encoding="utf-8")
    return bands

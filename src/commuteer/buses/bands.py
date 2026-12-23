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

import bisect
import gzip
import json
import math
from collections import Counter, defaultdict
from collections.abc import Iterable, Mapping, Sequence
from datetime import UTC, date, datetime
from itertools import accumulate
from pathlib import Path
from typing import Any

FORMAT = "commuteer-bus-bands/2"
PROBS = [0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95]
EDGES = [5, 10, 20, 30, 45, None]  # bucket upper bounds on sched_lead_min; None = open
ROUTE_MIN_ROWS = 200  # a route is exported only with at least this many rows in the window
ROUTE_BUCKET_MIN_ROWS = 20  # below this a route bucket is left out (client falls back)
SHRINK_K = 400
STEP = 0.1  # minutes; the app shows whole minutes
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
    """GTFS-RT route ids look like '2 466 c a' or, since November 2026, '2_466_c_a': the
    short name is the second token."""
    parts = route_id.replace("_", " ").split()
    return parts[1] if len(parts) >= 2 else route_id.strip()


def _bucket(lead: float) -> int:
    return next(i for i, e in enumerate(EDGES) if e is None or lead < e)


def quantile_sorted(xs: Sequence[float], p: float) -> float:
    """Linear interpolation on sorted data, same as numpy's default."""
    k = p * (len(xs) - 1)
    lo, hi = math.floor(k), math.ceil(k)
    return xs[lo] + (xs[hi] - xs[lo]) * (k - lo)


def _quantiles(counts: Counter[int]) -> list[float]:
    """PROBS quantiles of a histogram in STEP-minute bins; same rule as `quantile_sorted`."""
    bins = sorted(counts)
    upto = list(accumulate(counts[b] for b in bins))  # rank just past each bin

    def at(rank: int) -> float:
        return bins[bisect.bisect_right(upto, rank)] * STEP

    out = []
    for p in PROBS:
        k = p * (upto[-1] - 1)
        lo, hi = at(math.floor(k)), at(math.ceil(k))
        out.append(round(lo + (hi - lo) * (k - math.floor(k)), 2))
    return out


def _shrink(route: list[float], glob: list[float], n: int) -> list[float]:
    w = n / (n + SHRINK_K)
    return [round(w * r + (1 - w) * g, 2) for r, g in zip(route, glob, strict=True)]


# (route, period, bucket) -> histograms of (live residuals, timetable delays); "" = all routes.
_Acc = dict[tuple[str, str, int], tuple[Counter[int], Counter[int]]]


class DayCounts:
    """Everything the bands need from some rows, small enough to keep for every past day.

    A day has over a million rows, too many to read again for 28 days every night. Histograms
    add up exactly, so the window is just the sum of its days."""

    def __init__(self) -> None:
        self.cells: dict[str, _Acc] = defaultdict(dict)  # by service date
        self.rows: dict[str, Counter[str]] = defaultdict(Counter)  # by service date, per route

    def add(self, r: Mapping[str, object]) -> None:
        row = _parse(r)
        if row is None:
            return
        route, period, bucket, live, tt = row
        day = str(r.get("service_date", ""))
        self.rows[day][route] += 1
        acc = self.cells[day]
        # Only the finest cells: totals over routes and periods are summed later.
        cell = acc.setdefault((route, period or "", bucket), (Counter(), Counter()))
        cell[0][round(live / STEP)] += 1
        cell[1][round(tt / STEP)] += 1


def counts_key(day: date) -> str:
    return f"silver/bus_band_counts/date={day.isoformat()}/bus_band_counts.json.gz"


def counts_blob(c: DayCounts) -> bytes:
    doc = {
        day: [
            [*key, *(x for h in cell for x in (list(h), list(h.values())))]
            for key, cell in acc.items()
        ]
        for day, acc in c.cells.items()
    }
    return gzip.compress(json.dumps(doc, separators=(",", ":")).encode(), mtime=0)


def counts_from_blob(blob: bytes) -> DayCounts:
    c = DayCounts()
    for day, cells in json.loads(gzip.decompress(blob)).items():
        for route, period, bucket, lb, ln, tb, tn in cells:
            pair = (
                Counter(dict(zip(lb, ln, strict=True))),
                Counter(dict(zip(tb, tn, strict=True))),
            )
            c.cells[day][(route, period, bucket)] = pair
            c.rows[day][route] += pair[0].total()
    return c


def count_rows(rows: Iterable[Mapping[str, object]]) -> DayCounts:
    c = DayCounts()
    for r in rows:
        c.add(r)
    return c


def _parse(r: Mapping[str, Any]) -> tuple[str, str | None, int, float, float] | None:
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


def _bucket_json(edge: int | None, live: Counter[int], tt: Counter[int]) -> dict[str, Any]:
    return {
        "maxLeadMin": edge,
        "live": _quantiles(live),
        "timetable": _quantiles(tt),
        "n": live.total(),
    }


def _global_buckets(acc: _Acc, period: str) -> dict[int, dict[str, Any]]:
    out = {}
    for i, edge in enumerate(EDGES):
        a = acc.get(("", period, i))
        if a and a[0]:
            out[i] = _bucket_json(edge, a[0], a[1])
    return out


def _route_buckets(
    acc: _Acc, route: str, period: str, glob: dict[int, dict[str, Any]]
) -> list[dict[str, Any]]:
    out = []
    for i, edge in enumerate(EDGES):
        a = acc.get((route, period, i))
        if a is None or a[0].total() < ROUTE_BUCKET_MIN_ROWS or i not in glob:
            continue
        b = _bucket_json(edge, a[0], a[1])
        g = glob[i]
        b["live"] = _shrink(b["live"], g["live"], b["n"])
        b["timetable"] = _shrink(b["timetable"], g["timetable"], b["n"])
        out.append(b)
    return out


def build_bands(
    batches: Iterable[DayCounts | Iterable[Mapping[str, Any]]],
    *,
    min_day_rows: int = MIN_DAY_ROWS,
    route_min_rows: int = ROUTE_MIN_ROWS,
    generated: datetime | None = None,
) -> dict[str, Any]:
    """Bands from silver bus_examples rows (or their counts), one batch per file (service day).

    Days with fewer than `min_day_rows` usable rows are dropped as incomplete."""
    acc: _Acc = defaultdict(lambda: (Counter(), Counter()))
    route_rows: Counter[str] = Counter()
    days: set[str] = set()
    for batch in batches:
        counts = batch if isinstance(batch, DayCounts) else count_rows(batch)
        for day, per_route in counts.rows.items():
            if per_route.total() < min_day_rows:
                continue
            days.add(day)
            route_rows.update(per_route)
            for (route, period, bucket), (live, tt) in counts.cells[day].items():
                for p in (ALL, period) if period else (ALL,):
                    for name in ("", route):
                        cell = acc[(name, p, bucket)]
                        cell[0].update(live)
                        cell[1].update(tt)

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
        "rows": route_rows.total(),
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
    from commuteer.buses.history import _key_date, read_csv_gz, silver_window_keys

    def batch(key: str) -> DayCounts:
        day = _key_date(key)
        if day is not None and sink.exists(counts_key(day)):
            return counts_from_blob(sink.get(counts_key(day)))
        return count_rows(read_csv_gz(sink.get(key)))

    keys = silver_window_keys(sink, "bus_examples", end, window_days)
    return build_bands((batch(k) for k in keys), **kw)


def export_bands(
    data: Path, out: Path, routes: set[str] | None = None, **kw: Any
) -> dict[str, Any]:
    """Write the bands bundled with the app, keeping only `routes` (short names) if given."""
    from commuteer.collector.storage import LocalSink

    bands = bands_from_sink(LocalSink(data), **kw)
    out.parent.mkdir(parents=True, exist_ok=True)
    if routes is not None:
        bands["routes"] = {r: b for r, b in bands["routes"].items() if r in routes}
    out.write_text(json.dumps(bands, separators=(",", ":")), encoding="utf-8")
    return bands

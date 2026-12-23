from __future__ import annotations

import csv
import gzip
import json
from collections import Counter
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import pytest

from commuteer.buses import bands as B
from commuteer.buses.bands import build_bands, export_bands, period_of, route_short_name

COLS = [
    "service_date",
    "trip",
    "route",
    "from_stop",
    "to_stop",
    "lead_target_min",
    "lead_min",
    "sched_lead_min",
    "since_last_stop_min",
    "stops_ahead",
    "remaining_sched_min",
    "hour",
    "weekday",
    "tfi",
    "gps_delay",
    "gps_trend",
    "actual",
]


def test_export_bands(tmp_path: Path) -> None:
    d = tmp_path / "silver" / "bus_examples" / "date=2026-01-01"
    d.mkdir(parents=True)
    with gzip.open(d / "bus_examples.csv.gz", "wt", newline="") as fh:
        w = csv.DictWriter(fh, COLS)
        w.writeheader()
        for i in range(101):  # residual 0..100 -> 0.01 quantiles, tfi=1
            route = "X 466 a" if i < 50 else "X 20 a"
            w.writerow(
                {c: "" for c in COLS}
                | {
                    "service_date": "2026-01-01",
                    "route": route,
                    "sched_lead_min": "7",
                    "tfi": "1",
                    "actual": str(i + 1),
                }
            )
        w.writerow(
            {c: "" for c in COLS}
            | {
                "service_date": "2026-01-02",
                "route": "X",
                "sched_lead_min": "60",
                "tfi": "",
                "actual": "3",
            }
        )
    out = tmp_path / "bands.json"
    export_bands(tmp_path, out, min_day_rows=1)
    b = json.loads(out.read_text())
    assert b["format"] == "commuteer-bus-bands/2"
    assert datetime.fromisoformat(b["generated"]).tzinfo is not None
    assert b["rows"] == 101 and b["days"] == 1
    [bk] = b["buckets"]
    assert bk["maxLeadMin"] == 10 and bk["n"] == 101
    assert bk["live"] == [5, 10, 25, 50, 75, 90, 95]
    assert bk["timetable"] == [6, 11, 26, 51, 76, 91, 96]
    assert b["routes"] == {}  # each route has < 200 rows
    assert b["periods"] == {p: [] for p in B.PERIODS}  # no hour/weekday in these rows


def _row(
    route: str,
    actual: float,
    tfi: float = 0.0,
    lead: float = 7,
    hour: float = 12,
    weekday: int = 2,
    day: str = "2026-01-01",
) -> dict[str, str]:
    return {
        "service_date": day,
        "route": route,
        "sched_lead_min": str(lead),
        "tfi": str(tfi),
        "actual": str(actual),
        "hour": str(hour),
        "weekday": str(weekday),
    }


@pytest.mark.parametrize(
    ("hour", "weekday", "period"),
    [
        (6.99, 0, "evening"),
        (7.0, 0, "am_peak"),
        (9.99, 4, "am_peak"),
        (10.0, 1, "midday"),
        (15.9, 2, "midday"),
        (16.0, 3, "pm_peak"),
        (18.99, 3, "pm_peak"),
        (19.0, 3, "evening"),
        (23.5, 4, "evening"),
        (8.0, 5, "weekend"),
        (17.0, 6, "weekend"),
    ],
)
def test_period_of(hour: float, weekday: int, period: str) -> None:
    assert period_of(hour, weekday) == period


def test_route_short_name() -> None:
    assert route_short_name("03C 126 e a") == "126"
    assert route_short_name("X 466 a") == "466"
    assert route_short_name("2_466_c_a") == "466"  # the format since November 2026
    assert route_short_name("466") == "466"


def test_every_route_with_enough_rows_is_exported() -> None:
    rows = (
        [_row("A 466 x", i % 10) for i in range(250)]
        + [_row("A 20 x", i % 10) for i in range(200)]
        + [_row("A 7 x", i % 10) for i in range(199)]
    )
    b = build_bands([rows], min_day_rows=1)
    assert set(b["routes"]) == {"466", "20"}
    assert b["rows"] == 649


def test_route_bands_shrink_towards_global() -> None:
    # Route 1 is always 10 min late, everything else on time.
    rows = [_row("A 1 x", 10.0) for _ in range(300)] + [_row("A 2 x", 0.0) for _ in range(900)]
    b = build_bands([rows], min_day_rows=1)
    [glob] = b["buckets"]
    q_global = glob["live"]
    [r1] = b["routes"]["1"]["all"]
    w = 300 / (300 + B.SHRINK_K)
    assert r1["n"] == 300
    assert r1["live"] == [round(w * 10 + (1 - w) * g, 2) for g in q_global]
    assert r1["live"][3] == pytest.approx(w * 10, abs=0.01)  # global median is 0
    # More data -> closer to the route's own value.
    more = build_bands(
        [[_row("A 1 x", 10.0) for _ in range(3000)] + [_row("A 2 x", 0.0) for _ in range(900)]],
        min_day_rows=1,
    )
    assert more["routes"]["1"]["all"][0]["live"][3] > r1["live"][3]


def test_period_stratified_bands_and_fallbacks() -> None:
    am = [_row("A 1 x", 2.0, hour=8) for _ in range(250)]
    ev = [_row("A 1 x", 20.0, hour=21) for _ in range(250)]
    we = [_row("A 2 x", 5.0, hour=12, weekday=6) for _ in range(30)]
    b = build_bands([am + ev + we], min_day_rows=1)
    assert set(b["periods"]) == set(B.PERIODS)
    assert b["periods"]["am_peak"][0]["live"][3] == 2.0
    assert b["periods"]["evening"][0]["live"][3] == 20.0
    assert b["periods"]["weekend"][0]["n"] == 30
    assert b["periods"]["midday"] == []
    r1 = b["routes"]["1"]
    assert set(r1) == {"all", "am_peak", "evening"}  # empty periods omitted
    # Route-period bands shrink toward the global *period* bands, which here are the same.
    assert r1["am_peak"][0]["live"][3] == 2.0
    assert r1["evening"][0]["live"][3] == 20.0
    assert b["routes"]["1"]["all"][0]["n"] == 500
    assert "2" not in b["routes"]  # 30 rows: global weekend only


def test_small_route_buckets_are_left_out() -> None:
    rows = [_row("A 1 x", 1.0, lead=3) for _ in range(250)] + [
        _row("A 1 x", 1.0, lead=50) for _ in range(B.ROUTE_BUCKET_MIN_ROWS - 1)
    ]
    b = build_bands([rows], min_day_rows=1)
    assert [k["maxLeadMin"] for k in b["buckets"]] == [5, None]
    assert [k["maxLeadMin"] for k in b["routes"]["1"]["all"]] == [5]


def _write_day(root: Path, day: date, n: int) -> None:
    d = root / "silver" / "bus_examples" / f"date={day.isoformat()}"
    d.mkdir(parents=True)
    with gzip.open(d / "bus_examples.csv.gz", "wt", newline="") as fh:
        w = csv.DictWriter(fh, COLS)
        w.writeheader()
        for i in range(n):
            w.writerow({c: "" for c in COLS} | _row("A 1 x", i % 7, day=day.isoformat()))


def test_rolling_window_and_small_days(tmp_path: Path) -> None:
    start = date(2026, 1, 1)
    for i in range(30):  # 30 days; day 29 is a partial (outage) day
        _write_day(tmp_path, start + timedelta(days=i), 40 if i == 28 else B.MIN_DAY_ROWS)
    b = export_bands(tmp_path, tmp_path / "out.json")
    # Last 28 days = Jan 3..30, minus the 40-row Jan 29.
    assert b["days"] == 27
    assert b["first_day"] == "2026-01-03" and b["last_day"] == "2026-01-30"
    assert b["rows"] == 27 * B.MIN_DAY_ROWS
    gen = datetime.fromisoformat(b["generated"])
    assert abs((datetime.now(UTC) - gen).total_seconds()) < 60


def test_window_ends_at_given_day(tmp_path: Path) -> None:
    from commuteer.buses.bands import bands_from_sink
    from commuteer.collector.storage import LocalSink

    for i in range(5):
        _write_day(tmp_path, date(2026, 1, 1) + timedelta(days=i), B.MIN_DAY_ROWS)
    b = bands_from_sink(LocalSink(tmp_path), date(2026, 1, 3), window_days=2)
    assert (b["first_day"], b["last_day"], b["days"]) == ("2026-01-02", "2026-01-03", 2)


def test_empty_history() -> None:
    b = build_bands([])
    assert b["days"] == 0 and b["buckets"] == [] and b["routes"] == {}


def test_saved_day_counts_give_the_same_bands_as_the_rows() -> None:
    now = datetime(2026, 1, 2, tzinfo=UTC)
    rows = [
        _row(f"A {i % 2} x", i % 13 / 3, tfi=i % 5, lead=i % 50, hour=i % 24, weekday=i % 7)
        for i in range(2000)
    ]
    saved = B.counts_from_blob(B.counts_blob(B.count_rows(rows)))
    assert build_bands([saved], generated=now) == build_bands([rows], generated=now)


def test_histogram_quantiles_match_sorted_values() -> None:
    xs = [round(((i * 37) % 101) / 10 - 3, 1) for i in range(500)]
    exact = [round(B.quantile_sorted(sorted(xs), p), 2) for p in B.PROBS]
    assert B._quantiles(Counter(round(x / B.STEP) for x in xs)) == pytest.approx(exact, abs=0.011)

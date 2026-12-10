from __future__ import annotations

import gzip
import json
from datetime import date

import pytest

from commuteer.buses import history
from commuteer.buses.history import (
    EVENT_COLUMNS,
    Fix,
    StopTime,
    TripInfo,
    dwell_times,
    haversine_m,
    read_csv_gz,
    silver_key,
    silver_window_keys,
    stop_events,
    to_csv_gz,
)
from commuteer.buses.segments import build_segments, segments_from_sink
from commuteer.collector.storage import LocalSink

DAY = "2026-10-28"  # a Wednesday; Irish summer time (UTC+1)


def _events(
    trip: str,
    stops: list[tuple[str, float, float | None]],
    route: str = "120 > Edenderry",
    day: str = DAY,
) -> list[dict[str, str]]:
    """Rows like silver bus_stop_events: (stop_id, sched_s, delay_min or None)."""
    rows = []
    for i, (stop, sched, delay) in enumerate(stops):
        rows.append(
            {
                "service_date": day,
                "train_code": trip,
                "route": route,
                "station": stop,
                "loc_order": str(i + 1),
                "sched_arr_s": str(sched),
                "arr_delay_min": "" if delay is None else str(delay),
                "dist_m": "" if i == 0 else "1000",
                "dwell_s": "30",
            }
        )
    return rows


def test_haversine() -> None:
    assert haversine_m(53.0, -7.0, 53.0, -7.0) == 0
    assert haversine_m(53.0, -7.0, 54.0, -7.0) == pytest.approx(111_195, rel=1e-3)


def test_segment_medians_and_p80() -> None:
    # Stop A at 08:00, B 2 min later by timetable; actual running time 100..140 s.
    rows = []
    for k, run in enumerate([100, 110, 120, 130, 140]):
        rows += _events(f"T{k}", [("A", 8 * 3600, 0.0), ("B", 8 * 3600 + 120, (run - 120) / 60)])
    seg = build_segments([rows])
    assert seg["format"] == "commuteer-bus-segments/1"
    assert seg["days"] == 1 and seg["rows"] == 5
    entry = seg["routes"]["120"]["A>B"]
    assert set(entry) == {"all", "am_peak"}  # 08:00 Irish time on a Wednesday
    p50, p80, dwell, kmh, n = entry["all"]
    assert (p50, p80, dwell, n) == (120.0, 132.0, 30.0, 5)
    assert kmh == pytest.approx(1000 / 120 * 3.6, abs=0.1)
    assert entry["am_peak"] == entry["all"]


def test_segments_skip_unknown_and_implausible_pairs() -> None:
    rows = []
    for k in range(5):
        rows += _events(
            f"T{k}",
            [
                ("A", 36000, 0.0),
                ("B", 36060, None),  # never matched: A>B and B>C unknown
                ("C", 36120, 0.0),
                ("D", 36180, -2.0),  # arrives before C: negative running time
                ("E", 36240, 0.0),
            ],
        )
    seg = build_segments([rows])
    assert set(seg["routes"]["120"]) == {"D>E"}
    assert seg["routes"]["120"]["D>E"]["midday"][0] == 180.0


def test_segments_min_n_and_periods() -> None:
    am = [_events(f"A{k}", [("A", 8 * 3600, 0.0), ("B", 8 * 3600 + 60, 0.0)]) for k in range(3)]
    pm = [_events(f"P{k}", [("A", 17 * 3600, 0.0), ("B", 17 * 3600 + 60, 1.0)]) for k in range(3)]
    seg = build_segments([[r for t in am + pm for r in t]], min_n=3)
    entry = seg["routes"]["120"]["A>B"]
    assert entry["am_peak"][0] == 60.0 and entry["pm_peak"][0] == 120.0
    assert entry["all"][4] == 6
    both = [r for t in am + pm for r in t]
    assert build_segments([both], min_n=4)["routes"]["120"]["A>B"].keys() == {"all"}
    weekend = _events("W", [("A", 8 * 3600, 0.0), ("B", 8 * 3600 + 60, 0.0)], day="2026-10-31")
    seg = build_segments([weekend], min_n=1)
    assert set(seg["routes"]["120"]["A>B"]) == {"all", "weekend"}


def test_segments_without_distance_or_dwell() -> None:
    rows = []
    for k in range(5):
        for r in _events(f"T{k}", [("A", 36000, 0.0), ("B", 36060, 0.0)]):
            rows.append({c: v for c, v in r.items() if c not in ("dist_m", "dwell_s")})
    _, _, dwell, kmh, n = build_segments([rows])["routes"]["120"]["A>B"]["all"]
    assert dwell is None and kmh is None and n == 5


def _fix(t: int, lat: float, lon: float = -7.0) -> Fix:
    return Fix("T", "20261028", "R", lat, lon, t)


def test_dwell_times() -> None:
    stops = [StopTime("A", 1, 0, 53.0, -7.0), StopTime("B", 2, 60, 53.01, -7.0)]
    fixes = [
        _fix(1000, 53.0),
        _fix(1030, 53.0001),  # ~11 m away: still at the stop
        _fix(1060, 53.0002),
        _fix(1090, 53.005),  # moving
        _fix(1120, 53.0098),  # ~22 m before B
    ]
    dwells = dwell_times(fixes, stops, [1000.0, 1120.0])
    assert dwells == [60.0, 0.0]
    assert dwell_times(fixes, stops, [None, 5000.0]) == [None, None]  # B passage far in time


def test_stop_events_include_distance_and_dwell() -> None:
    stops = [StopTime("A", 1, 8 * 3600, 53.0, -7.0), StopTime("B", 2, 8 * 3600 + 120, 53.01, -7.0)]
    midnight = history.service_midnight("20261028")
    t0 = midnight + 8 * 3600
    fixes = [_fix(t0 - 30, 52.999), _fix(t0, 53.0), _fix(t0 + 30, 53.0), _fix(t0 + 150, 53.01)]
    rows = stop_events({("T", "20261028"): fixes}, {"T": TripInfo("120 > Edenderry", stops)})
    assert [r["dist_m"] for r in rows] == [None, pytest.approx(1111.9, abs=1)]
    assert rows[0]["dwell_s"] == 30.0
    assert set(EVENT_COLUMNS) >= set(rows[0])
    # Round-trips through the silver CSV and into the segment builder.
    back = read_csv_gz(to_csv_gz(rows, EVENT_COLUMNS))
    seg = build_segments([back], min_n=1)
    p50, _, dwell, kmh, _ = seg["routes"]["120"]["A>B"]["all"]
    assert dwell == 30.0 and kmh is not None and p50 > 0


def test_silver_window_and_sink_export(tmp_path) -> None:  # type: ignore[no-untyped-def]
    sink = LocalSink(tmp_path)
    for d in range(1, 31):
        day = date(2026, 10, d)
        rows: list[dict[str, object]] = []
        for k in range(5):
            events = _events(
                f"T{k}",
                [("A", 36000, 0.0), ("B", 36060, 0.0)],
                day=day.isoformat(),
            )
            rows.extend(dict[str, object](r) for r in events)
        sink.put(silver_key("bus_stop_events", day), to_csv_gz(rows, EVENT_COLUMNS))
    keys = silver_window_keys(sink, "bus_stop_events")
    assert len(keys) == 28 and "date=2026-10-03" in keys[0] and "date=2026-10-30" in keys[-1]
    keys = silver_window_keys(sink, "bus_stop_events", date(2026, 10, 10), days=3)
    assert ["date=2026-10-08" in keys[0], len(keys)] == [True, 3]
    assert silver_window_keys(sink, "nothing") == []
    seg = segments_from_sink(sink)
    assert seg["days"] == 28 and seg["routes"]["120"]["A>B"]["all"][4] == 140
    json.loads(json.dumps(seg))  # plain JSON
    assert gzip.compress(json.dumps(seg).encode())

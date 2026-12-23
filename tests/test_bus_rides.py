from __future__ import annotations

import csv
import gzip
import struct
import zipfile
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from commuteer.buses import history as h
from commuteer.buses import rides as r
from commuteer.collector.keys import bronze_key
from commuteer.collector.storage import LocalSink

START = datetime(2026, 12, 14, 8, 0, tzinfo=UTC)
T0 = int(START.timestamp())
SPEED = 0.0001  # degrees north per second: ~11 m/s


def _track(t0: int, t1: int, step: int, lat0: float = 53.40, lon: float = -7.9) -> list[h.Fix]:
    return [
        h.Fix("T", "20261214", "R", lat0 + SPEED * (t - T0), lon, t) for t in range(t0, t1, step)
    ]


def test_finds_the_bus_that_moved_with_the_phone() -> None:
    phone = _track(T0, T0 + 600, 1)
    buses = {
        ("ridden", "20261214"): _track(T0 - 300, T0 + 900, 30),
        ("one behind", "20261214"): _track(T0 - 300, T0 + 900, 30, lat0=53.38),
        ("other road", "20261214"): _track(T0 - 300, T0 + 900, 30, lon=-7.8),
    }
    (ride,) = r.find_rides(phone, buses)
    assert ride.trip_id == "ridden"
    assert ride.start == T0
    assert ride.distance_m < 5


def test_passing_or_standing_next_to_a_bus_is_not_a_ride() -> None:
    parked = [h.Fix("", "", "", 53.43, -7.9, t) for t in range(T0, T0 + 600)]
    bus = {("passes", "20261214"): _track(T0, T0 + 600, 30)}
    assert r.find_rides(parked, bus) == []
    both_parked = {("parked", "20261214"): parked[::30]}
    assert r.find_rides(parked, both_parked) == []


def test_a_change_of_bus_gives_two_rides() -> None:
    phone = _track(T0, T0 + 900, 1)
    buses = {
        ("first", "20261214"): _track(T0, T0 + 400, 30),
        ("second", "20261214"): _track(T0 + 450, T0 + 900, 30),
    }
    assert [m.trip_id for m in r.find_rides(phone, buses)] == ["first", "second"]


def test_a_gap_in_the_recording_is_not_guessed() -> None:
    phone = _track(T0, T0 + 60, 1) + _track(T0 + 540, T0 + 600, 1)
    assert r.find_rides(phone, {("b", "20261214"): _track(T0, T0 + 600, 30)}) == []


def _varint(n: int) -> bytes:
    out = b""
    while n > 127:
        out += bytes([n & 127 | 128])
        n >>= 7
    return out + bytes([n])


def _field(n: int, payload: bytes) -> bytes:
    return _varint(n << 3 | 2) + _varint(len(payload)) + payload


def _snapshot(f: h.Fix) -> bytes:
    trip = _field(1, f.trip_id.encode()) + _field(3, f.start_date.encode())
    pos = _varint(1 << 3 | 5) + struct.pack("<f", f.lat)
    pos += _varint(2 << 3 | 5) + struct.pack("<f", f.lon)
    vehicle = _field(1, trip) + _field(2, pos) + _varint(5 << 3) + _varint(f.t)
    return gzip.compress(_field(2, _field(1, b"e") + _field(4, vehicle)))


def test_recording_to_stop_times_end_to_end(tmp_path: Path) -> None:
    sink = LocalSink(tmp_path / "data")
    for f in _track(T0 - 300, T0 + 900, 30):
        at = datetime.fromtimestamp(f.t, UTC) + timedelta(seconds=10)
        sink.put(bronze_key("nta_vehicles", at, "pb"), _snapshot(f))
    gtfs = tmp_path / "data/bronze/gtfs_static/date=2026-12-14/GTFS.zip"
    gtfs.parent.mkdir(parents=True)
    with zipfile.ZipFile(gtfs, "w") as z:
        z.writestr("trips.txt", "trip_id,route_id,trip_headsign\nT,R,TUS\n")
        z.writestr("routes.txt", "route_id,route_short_name\nR,A1\n")
        z.writestr(
            "stops.txt", "stop_id,stop_lat,stop_lon\nS1,53.41,-7.9\nS2,53.44,-7.9\nS3,53.48,-7.9\n"
        )
        z.writestr(
            "stop_times.txt",
            "trip_id,stop_sequence,stop_id,departure_time\n"
            "T,1,S1,08:01:00\nT,2,S2,08:05:00\nT,3,S3,08:12:00\n",
        )
    shared = tmp_path / "trips.zip"
    lines = ["t_ms,lat,lon,accuracy_m,speed_mps,bearing_deg"]
    lines += [f"{f.t * 1000},{f.lat:.6f},{f.lon:.6f},5,11.0,0" for f in _track(T0, T0 + 600, 1)]
    with zipfile.ZipFile(shared, "w") as z:
        z.writestr("20261214T080000Z.csv", "\n".join(lines) + "\n17654")  # cut short mid-line
        z.writestr(
            "20261214T200000Z.csv", lines[0] + "\n" + lines[1].replace(str(T0), str(T0 + 43200))
        )

    out = tmp_path / "rides.csv"
    summary = r.export_rides(shared, sink, out)

    assert summary[0].startswith("20261214T080000Z: A1 > TUS, 2 stops")
    assert "no bus matched" in summary[1]
    rows = list(csv.DictReader(out.open(encoding="utf-8")))
    # S3 is past where the rider got off.
    assert [x["stop_id"] for x in rows] == ["S1", "S2"]
    assert [int(x["delay_s"]) for x in rows] == pytest.approx([40, 100], abs=1)


def test_timetable_falls_back_when_trips_were_renumbered(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    has = {"old.zip": {"a", "b"}, "new.zip": {"c"}, "spare.zip": {"d"}}
    opened: list[str] = []

    def fake(path: Path, ids: set[str]) -> dict[str, h.TripInfo]:
        opened.append(path.name)
        return {t: h.TripInfo(path.name, []) for t in ids & has[path.name]}

    monkeypatch.setattr(h, "load_timetable", fake)
    zips = [Path(n) for n in has]
    assert {k: v.route for k, v in h.load_timetables(zips, {"a", "b", "c"}).items()} == {
        "a": "old.zip",
        "b": "old.zip",
        "c": "new.zip",
    }
    assert opened == ["old.zip", "new.zip"]

    sink = LocalSink(tmp_path)
    for d in ("12-01", "12-05", "12-09", "12-12"):
        sink.put(f"bronze/gtfs_static/date=2026-{d}/x.zip", b"")
    days = [
        k.split("date=2026-")[1][:5] for k in h.timetable_keys(sink, datetime(2026, 12, 9).date())
    ]
    assert days == ["12-09", "12-12", "12-05"]

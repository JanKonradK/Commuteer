from __future__ import annotations

import gzip
import itertools
import json
import zipfile
from datetime import date
from pathlib import Path

import pytest

from commuteer.buses import gtfsrt
from commuteer.buses.pack import (
    SHAPES_BUDGET_BYTES,
    active_dates,
    build_bundle,
    build_pack,
    decode_polyline,
    encode_polyline,
    gtfs_colour,
    gtfs_minutes,
    metres_between,
    shapes_size,
    simplify,
)

FIXTURE = Path(__file__).parent / "fixtures" / "nta_trip_updates.pb.gz"


def test_decoder_matches_official_bindings() -> None:
    rt = pytest.importorskip("google.transit.gtfs_realtime_pb2")
    raw = gzip.decompress(FIXTURE.read_bytes())
    official = rt.FeedMessage()
    official.ParseFromString(raw)

    timestamp, trips = gtfsrt.decode_trip_updates(raw)

    assert timestamp == official.header.timestamp
    # Extra (ADDED) trips have no trip_id, so they can't be matched to a timetable: skipped.
    expected = [
        e.trip_update
        for e in official.entity
        if e.HasField("trip_update") and e.trip_update.trip.trip_id
    ]
    assert len(trips) == len(expected) > 1000
    for tu in expected:
        got = trips[tu.trip.trip_id]
        assert got.route_id == tu.trip.route_id
        assert got.start_date == tu.trip.start_date
        assert len(got.stops) == len(tu.stop_time_update)
        for mine, theirs in zip(got.stops, tu.stop_time_update, strict=True):
            assert mine.stop_id == theirs.stop_id
            assert mine.stop_sequence == (
                theirs.stop_sequence if theirs.HasField("stop_sequence") else None
            )
            if theirs.HasField("arrival") and theirs.arrival.HasField("delay"):
                assert mine.arrival_delay_s == theirs.arrival.delay
            if theirs.HasField("departure") and theirs.departure.HasField("delay"):
                assert mine.departure_delay_s == theirs.departure.delay


def test_decoder_handles_negative_delays() -> None:
    _, trips = gtfsrt.decode_trip_updates(gzip.decompress(FIXTURE.read_bytes()))
    delays = [s.arrival_delay_s for t in trips.values() for s in t.stops if s.arrival_delay_s]
    assert min(delays) < 0 < max(delays)  # early and late buses both decode correctly


def test_gtfs_minutes_keeps_times_after_midnight() -> None:
    assert gtfs_minutes("07:30:00") == 450
    assert gtfs_minutes("25:10:45") == 25 * 60 + 11  # nearest minute


def test_active_dates_applies_calendar_and_exceptions() -> None:
    weekdays_only = {
        "monday": "1", "tuesday": "1", "wednesday": "1", "thursday": "1", "friday": "1",
        "saturday": "0", "sunday": "0", "start_date": "20261026", "end_date": "20261231",
    }  # fmt: skip
    # Mon 26 Oct .. Sun 1 Nov; Tue removed, Sat added by exceptions.
    exceptions = {date(2026, 10, 27): "2", date(2026, 10, 31): "1"}
    assert active_dates(weekdays_only, exceptions, date(2026, 10, 26), 7) == "1011110"
    assert active_dates(None, {date(2026, 10, 28): "1"}, date(2026, 10, 26), 4) == "0010"


def _write_gtfs(path: Path) -> None:
    files = {
        "agency.txt": "agency_id,agency_name\nBE,Bus Eireann\n",
        "routes.txt": (
            "route_id,agency_id,route_short_name,route_type\nR466,BE,466,3\nRAIL,BE,X,2\n"
        ),
        "stops.txt": (
            "stop_id,stop_name,stop_lat,stop_lon\n"
            "ATH,Athlone Stn,53.4268,-7.9352\n"
            "BAL,Ballymahon,53.5653,-7.7664\n"
            "CAV,Cavan Bus Stn,53.9904,-7.3636\n"  # ~75 km away: outside a 40 km radius
        ),
        "trips.txt": (
            "route_id,service_id,trip_id,trip_headsign\n"
            "R466,WK,T1,Cavan\nR466,NEVER,T2,Cavan\nRAIL,WK,T3,Train\n"
        ),
        "stop_times.txt": (
            "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
            "T1,07:30:00,07:30:00,ATH,1\nT1,07:56:00,07:56:00,BAL,4\nT1,09:32:00,09:32:00,CAV,13\n"
            "T2,10:00:00,10:00:00,ATH,1\nT2,10:26:00,10:26:00,BAL,4\n"
            "T3,10:00:00,10:00:00,ATH,1\nT3,10:26:00,10:26:00,BAL,2\n"
        ),
        "calendar.txt": (
            "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
            "WK,1,1,1,1,1,0,0,20260101,20271231\nNEVER,0,0,0,0,0,0,0,20260101,20271231\n"
        ),
        "calendar_dates.txt": "service_id,date,exception_type\n",
    }
    with zipfile.ZipFile(path, "w") as z:
        for name, text in files.items():
            z.writestr(name, text)


def test_build_pack_keeps_regional_bus_journeys(tmp_path: Path) -> None:
    gtfs = tmp_path / "gtfs.zip"
    _write_gtfs(gtfs)
    pack = build_pack(gtfs, radius_km=40, start=date(2026, 10, 26), days=7)

    assert [s[1] for s in pack["stops"]] == ["Athlone Stn", "Ballymahon", "Cavan Bus Stn"]
    assert [t[0] for t in pack["trips"]] == ["T1"]  # T2 never runs; T3 is a train
    _, route, service, headsign, calls = pack["trips"][0]
    assert pack["routes"][route][1] == "466" and headsign == "Cavan"
    assert pack["services"][service] == "1111100"
    # Every stop to the end of the route, also past 40 km.
    assert calls == [[0, 1, 450, 450], [1, 4, 476, 476], [2, 13, 572, 572]]


def test_vehicle_positions_match_history_decoder() -> None:
    from commuteer.buses.gtfsrt import decode_vehicle_positions
    from commuteer.buses.history import decode_vehicles

    raw = gzip.decompress((Path(__file__).parent / "fixtures" / "nta_vehicles.pb.gz").read_bytes())
    _, fixes = decode_vehicle_positions(raw)
    old = {f.trip_id: f for f in decode_vehicles(raw)}
    assert fixes and set(fixes) == set(old)
    some = next(iter(fixes.values()))
    assert (some.lat, some.lon) == (old[some.trip_id].lat, old[some.trip_id].lon)


def test_vehicle_feed_timestamp_matches_official_bindings() -> None:
    """bus_live reports this header timestamp as `vehicles_timestamp`."""
    rt = pytest.importorskip("google.transit.gtfs_realtime_pb2")
    raw = gzip.decompress((Path(__file__).parent / "fixtures" / "nta_vehicles.pb.gz").read_bytes())
    official = rt.FeedMessage()
    official.ParseFromString(raw)
    timestamp, fixes = gtfsrt.decode_vehicle_positions(raw)
    assert timestamp == official.header.timestamp > 0
    newest = max(f.t for f in fixes.values())
    assert abs(timestamp - newest) < 600  # positions are as fresh as the feed


def test_vehicle_fixes_carry_service_date() -> None:
    """The phantom filter in bus_live relies on start_date being decoded."""
    raw = gzip.decompress((Path(__file__).parent / "fixtures" / "nta_vehicles.pb.gz").read_bytes())
    _, fixes = gtfsrt.decode_vehicle_positions(raw)
    assert all(len(f.start_date) == 8 and f.start_date.isdigit() for f in fixes.values())


# --- #105 shapes, #109 route colours ---------------------------------------------------------


def test_polyline_matches_google_reference_and_round_trips() -> None:
    # Example from Google's "Encoded Polyline Algorithm Format" documentation.
    pts = [(38.5, -120.2), (40.7, -120.95), (43.252, -126.453)]
    assert encode_polyline(pts) == "_p~iF~ps|U_ulLnnqC_mqNvxq`@"
    assert decode_polyline("_p~iF~ps|U_ulLnnqC_mqNvxq`@") == pts
    wiggly = [(53.4239 + i * 0.00137, -7.9407 - (i % 7) * 0.00091) for i in range(200)]
    for (a_lat, a_lon), (b_lat, b_lon) in zip(
        decode_polyline(encode_polyline(wiggly)), wiggly, strict=True
    ):
        assert abs(a_lat - b_lat) <= 5e-6 and abs(a_lon - b_lon) <= 5e-6
    assert decode_polyline(encode_polyline([])) == []


def test_douglas_peucker_drops_points_within_6m() -> None:
    # A straight 1 km east-west line with 2-4 m of GPS-like wobble, plus one real 50 m detour.
    lat0, lon0 = 53.42, -7.94
    dlat_per_m = 1 / 111_195
    line = [(lat0 + ((-1) ** i) * 3 * dlat_per_m, lon0 + i * 0.0003) for i in range(50)]
    line[25] = (lat0 + 50 * dlat_per_m, line[25][1])
    out = simplify(line, 6)
    assert out[0] == line[0] and out[-1] == line[-1]  # endpoints always kept
    assert line[25] in out  # the detour survives
    assert len(out) <= 9  # the wobble does not (only the detour's flanks are kept)
    assert simplify(line[:2], 6) == line[:2]
    assert simplify(line, 0) == line  # zero tolerance keeps every non-collinear point


def test_gtfs_colour_normalises() -> None:
    assert gtfs_colour("e2001a") == "E2001A"
    assert gtfs_colour("#00ff00") == "00FF00"
    assert gtfs_colour("") == gtfs_colour(None) == gtfs_colour("red") == ""


def _shape_points(
    a: tuple[float, float], b: tuple[float, float], n: int
) -> list[tuple[float, float]]:
    return [
        (a[0] + (b[0] - a[0]) * i / (n - 1), a[1] + (b[1] - a[1]) * i / (n - 1)) for i in range(n)
    ]


def _write_gtfs_v2(path: Path, km_units: bool = False, stop_dists: bool = True) -> None:
    """Athlone -> Ballymahon with shapes.txt, shape_dist_traveled and route colours."""
    ath, bal = (53.4268, -7.9352), (53.5653, -7.7664)
    pts = _shape_points(ath, bal, 120)
    total_m = sum(metres_between(p, q) for p, q in itertools.pairwise(pts))
    unit = 1000 if km_units else 1
    shape_rows = []
    walked = 0.0
    for i, p in enumerate(pts):
        if i:
            walked += metres_between(pts[i - 1], p)
        shape_rows.append(f"SH1,{p[0]:.6f},{p[1]:.6f},{i + 1},{walked / unit:.4f}")
    files = {
        "agency.txt": "agency_id,agency_name\nBE,Bus Eireann\n",
        "routes.txt": (
            "route_id,agency_id,route_short_name,route_type,route_color,route_text_color\n"
            "R466,BE,466,3,e2001a,FFFFFF\nR70,BE,70,3,,\n"
        ),
        "stops.txt": (
            "stop_id,stop_name,stop_lat,stop_lon\n"
            "ATH,Athlone Stn,53.4268,-7.9352\nBAL,Ballymahon,53.5653,-7.7664\n"
        ),
        "trips.txt": (
            "route_id,service_id,trip_id,trip_headsign,shape_id\n"
            "R466,WK,T1,Ballymahon,SH1\nR466,WK,T2,Ballymahon,SH1\nR70,WK,T3,Ballymahon,\n"
        ),
        "stop_times.txt": (
            "trip_id,arrival_time,departure_time,stop_id,stop_sequence,shape_dist_traveled\n"
            f"T1,07:30:00,07:30:00,ATH,1,0\nT1,07:56:00,07:56:00,BAL,2,{total_m / unit:.4f}\n"
            f"T2,08:30:00,08:30:00,ATH,1,0\nT2,08:56:00,08:56:00,BAL,2,{total_m / unit:.4f}\n"
            "T3,09:30:00,09:30:00,ATH,1,\nT3,09:56:00,09:56:00,BAL,2,\n"
        ),
        "shapes.txt": (
            "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence,shape_dist_traveled\n"
            + "\n".join(reversed(shape_rows))  # out of order on purpose: sorted by sequence
            + "\n"
        ),
        "calendar.txt": (
            "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
            "WK,1,1,1,1,1,0,0,20260101,20271231\n"
        ),
        "calendar_dates.txt": "service_id,date,exception_type\n",
    }
    if not stop_dists:  # like TFI's feed: stop_times has no shape_dist_traveled column
        files["stop_times.txt"] = "".join(
            line.rsplit(",", 1)[0] + "\n" for line in files["stop_times.txt"].splitlines()
        )
    with zipfile.ZipFile(path, "w") as z:
        for name, text in files.items():
            z.writestr(name, text)


@pytest.mark.parametrize("km_units", [False, True])
def test_pack_v2_has_shape_index_and_distances(tmp_path: Path, km_units: bool) -> None:
    gtfs = tmp_path / "gtfs.zip"
    _write_gtfs_v2(gtfs, km_units)
    pack, shapes = build_bundle(gtfs, radius_km=40, start=date(2026, 10, 26), days=7)

    assert pack["format"] == "commuteer-bus-pack/2"
    assert pack["version"].startswith("2026-10-26-")
    assert shapes["format"] == "commuteer-bus-shapes/1" and shapes["pack"] == pack["version"]
    assert "shapes" not in pack  # shapes live in their own lazily loaded file

    # Deduplicated: two trips share SH1, so one shape.
    assert [s[0] for s in shapes["shapes"]] == ["SH1"]
    by_id = {t[0]: t for t in pack["trips"]}
    assert by_id["T1"][5] == by_id["T2"][5] == 0  # shapeIdx
    assert len(by_id["T3"]) == 5  # no shape -> no shapeIdx

    # distM is metres whatever unit the feed used.
    calls = by_id["T1"][4]
    assert calls[0][4] == 0
    assert 18_000 < calls[1][4] < 20_000  # Athlone -> Ballymahon is ~19 km in a straight line
    assert all(len(c) == 4 for c in by_id["T3"][4])  # no shape_dist_traveled -> no distM

    # A straight line simplifies to its endpoints, which decode back to within ~1 m.
    line = decode_polyline(shapes["shapes"][0][1])
    assert len(line) == 2
    assert metres_between(line[0], (53.4268, -7.9352)) < 2
    assert metres_between(line[-1], (53.5653, -7.7664)) < 2
    assert shapes["shapes"][0][2] == 0  # starts at the beginning of the shape
    assert shapes_size(shapes) <= SHAPES_BUDGET_BYTES


def test_pack_carries_route_colours(tmp_path: Path) -> None:
    gtfs = tmp_path / "gtfs.zip"
    _write_gtfs_v2(gtfs)
    pack = build_pack(gtfs, radius_km=40, start=date(2026, 10, 26), days=7)
    routes = {r[0]: r for r in pack["routes"]}
    assert routes["R466"][1:] == ["466", "Bus Eireann", "E2001A", "FFFFFF"]
    assert routes["R70"][3:] == ["", ""]  # unset colours stay empty; the app picks a default


def test_pack_without_shapes_still_works(tmp_path: Path) -> None:
    gtfs = tmp_path / "gtfs.zip"
    _write_gtfs(gtfs)
    pack, shapes = build_bundle(gtfs, radius_km=40, start=date(2026, 10, 26), days=7)
    assert pack["routes"][0][3:] == ["", ""]
    assert len(pack["trips"][0]) == 5 and shapes["shapes"] == []


def _write_long_route(path: Path) -> None:
    """Dublin - Athlone - Galway: only Athlone is local, and Dublin is pick-up only."""
    files = {
        "agency.txt": "agency_id,agency_name\nCL,Citylink\nIR,Irish Rail\n",
        "routes.txt": (
            "route_id,agency_id,route_short_name,route_long_name,route_type\n"
            "R763,CL,763,,3\nFAR,CL,1,,3\n"
            "RAIL,IR,rail,Dublin - Galway - Outbound - Outbound,2\n"
        ),
        "stops.txt": (
            "stop_id,stop_name,stop_lat,stop_lon\nDUB,Dublin,53.3464,-6.2924\n"
            "LUC,Lucan,53.35,-6.45\nATH,Athlone,53.4268,-7.9352\nGAL,Galway,53.2737,-9.047\n"
        ),
        "trips.txt": (
            "route_id,service_id,trip_id,trip_headsign,shape_id,trip_short_name\n"
            "R763,WK,B1,Galway,,\nFAR,WK,B2,Lucan,,\nRAIL,WK,T1,Galway,,A703\n"
        ),
        "stop_times.txt": (
            "trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type,drop_off_type\n"
            "B1,08:00:00,08:00:00,DUB,1,0,1\nB1,08:20:00,08:20:00,LUC,2,0,1\n"
            "B1,09:30:00,09:30:00,ATH,3,0,0\nB1,10:40:00,10:40:00,GAL,4,1,0\n"
            "B2,08:00:00,08:00:00,DUB,1,0,0\nB2,08:20:00,08:20:00,LUC,2,0,0\n"
            "T1,07:00:00,07:00:00,DUB,1,0,1\nT1,08:20:00,08:21:00,ATH,2,0,0\n"
            "T1,09:20:00,09:20:00,GAL,3,1,0\n"
        ),
        "calendar.txt": (
            "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
            "WK,1,1,1,1,1,0,0,20260101,20271231\n"
        ),
        "calendar_dates.txt": "service_id,date,exception_type\n",
    }
    with zipfile.ZipFile(path, "w") as z:
        for name, text in files.items():
            z.writestr(name, text)


def test_local_buses_keep_every_stop_and_their_boarding_rules(tmp_path: Path) -> None:
    gtfs = tmp_path / "gtfs.zip"
    _write_long_route(gtfs)
    pack = build_pack(gtfs, radius_km=40, start=date(2026, 10, 26), days=7)
    assert [t[0] for t in pack["trips"]] == ["B1"]  # B2 never comes near Athlone
    names = [pack["stops"][c[0]][1] for c in pack["trips"][0][4]]
    assert names == ["Dublin", "Lucan", "Athlone", "Galway"]
    rules = [c[5] if len(c) > 5 else 0 for c in pack["trips"][0][4]]
    assert rules == [0, 2, 0, 0]  # Lucan: no getting off; the ends need no rule


def test_rail_pack_has_every_train_with_its_number(tmp_path: Path) -> None:
    from commuteer.buses.pack import build_rail

    gtfs = tmp_path / "gtfs.zip"
    _write_long_route(gtfs)
    rail = build_rail(gtfs, start=date(2026, 10, 26), days=7)
    assert [t[0] for t in rail["trips"]] == ["T1"] and rail["codes"] == ["A703"]
    assert rail["routes"][0][1] == "Dublin \N{EN DASH} Galway"
    assert rail["services"] == ["1111100"]
    assert rail["trips"][0][4][1][2:4] == [500, 501]  # arrives 08:20, leaves 08:21


def test_app_timetable_publishes_buses_and_trains(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from commuteer.collector import handlers
    from commuteer.collector.storage import LocalSink

    gtfs = tmp_path / "gtfs.zip"
    _write_long_route(gtfs)
    sink = LocalSink(tmp_path / "s3")
    sink.put("bronze/gtfs_static/date=2026-10-26/GTFS_All_x.zip", gtfs.read_bytes())
    sink.put(handlers.MANIFEST_KEY, b'{"bands": {"version": "b"}}')
    monkeypatch.setattr(handlers, "_sink", lambda: sink)
    monkeypatch.setattr(handlers, "Path", lambda _: tmp_path / "work.zip")
    out = handlers.app_timetable({"date": "2026-10-26"}, None)
    assert out["bus_trips"] == 1 and out["train_trips"] == 1
    manifest = json.loads(sink.get(handlers.MANIFEST_KEY))
    assert set(manifest) == {"bands", "pack", "shapes", "rail"}


def test_shapes_budget_is_enforced(tmp_path: Path) -> None:
    gtfs = tmp_path / "gtfs.zip"
    _write_gtfs_v2(gtfs)
    with pytest.raises(ValueError, match="budget"):
        build_bundle(gtfs, start=date(2026, 10, 26), days=7, shapes_budget=10)


def test_cli_writes_shapes_beside_pack(tmp_path: Path) -> None:
    from commuteer.buses.pack import main

    gtfs = tmp_path / "gtfs.zip"
    _write_gtfs_v2(gtfs)
    out = tmp_path / "data" / "bus-pack.json"
    main(["pack", "--gtfs", str(gtfs), "--out", str(out), "--days", "7"])
    shapes_path = out.with_name("bus-shapes.json")
    assert shapes_path.exists() and shapes_path.stat().st_size <= SHAPES_BUDGET_BYTES
    pack = json.loads(out.read_text(encoding="utf-8"))
    assert json.loads(shapes_path.read_text(encoding="utf-8"))["pack"] == pack["version"]


def test_publish_bundle_uses_manifest_layout_and_staging(tmp_path: Path) -> None:
    from commuteer.buses.pack import publish_bundle
    from commuteer.collector.handlers import MANIFEST_KEY
    from commuteer.collector.storage import LocalSink

    gtfs = tmp_path / "gtfs.zip"
    _write_gtfs_v2(gtfs)
    pack, shapes = build_bundle(gtfs, start=date(2026, 10, 26), days=7)
    sink = LocalSink(tmp_path / "s3")
    sink.put(MANIFEST_KEY, json.dumps({"bands": {"version": "b"}}).encode())

    staged = publish_bundle(sink, pack, shapes, date(2026, 12, 9), staging=True)
    assert json.loads(sink.get(MANIFEST_KEY)) == {"bands": {"version": "b"}}  # untouched
    staged_manifest = json.loads(sink.get("gold/app-data/staging/manifest.json"))
    assert set(staged_manifest) == {"pack", "shapes"}
    assert sink.exists(f"gold/app-data/staging/pack/{staged['pack']['version']}.json")

    live = publish_bundle(sink, pack, shapes, date(2026, 12, 9))
    manifest = json.loads(sink.get(MANIFEST_KEY))
    assert manifest["bands"] == {"version": "b"}  # nightly entries are kept
    assert manifest["pack"] == live["pack"] and manifest["shapes"] == live["shapes"]
    assert live["pack"]["key"] == f"gold/app-data/pack/{live['pack']['version']}.json"
    assert live["shapes"]["key"].startswith("gold/app-data/shapes/")


def test_days_left() -> None:
    from commuteer.buses.pack import days_left

    pack = {"start": "2026-12-01", "days": 120}
    assert days_left(pack, date(2026, 12, 1)) == 120
    assert days_left(pack, date(2027, 3, 31)) == 0


def test_dist_m_is_derived_from_the_shape_when_stop_times_lack_it(tmp_path: Path) -> None:
    gtfs = tmp_path / "gtfs.zip"
    _write_gtfs_v2(gtfs, stop_dists=False)
    pack = build_pack(gtfs, radius_km=40, start=date(2026, 10, 26), days=7)
    by_id = {t[0]: t for t in pack["trips"]}
    (_, _, _, _, d0), (_, _, _, _, d1) = by_id["T1"][4]
    assert d0 < 50 and 18_000 < d1 < 20_000
    assert all(len(c) == 4 for c in by_id["T3"][4])  # no shape: nothing to measure along


def test_shape_locate_follows_an_out_and_back_route() -> None:
    from commuteer.buses.pack import Shape

    a, b = (53.40, -7.95), (53.40, -7.90)  # ~3.3 km east, then back the same road
    out = _shape_points(a, b, 30)
    shape = Shape.from_gtfs([(p, None) for p in out + out[-2::-1]], unit=1)
    length = shape.along_m[-1]
    first, seg = shape.locate(a)
    far, seg = shape.locate(b, seg)
    back, _ = shape.locate(a, seg)  # same stop again: must match the return pass
    assert first < 5 and abs(far - length / 2) < 5 and abs(back - length) < 5

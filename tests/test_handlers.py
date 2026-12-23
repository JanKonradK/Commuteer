from __future__ import annotations

import gzip
import json
from collections.abc import Iterable, Iterator
from datetime import date
from pathlib import Path
from typing import Any

import boto3
import pytest
from moto import mock_aws

from commuteer.collector import handlers
from commuteer.collector.http import FetchError
from tests.conftest import FakeFetcher

FIXTURES = Path(__file__).parent / "fixtures"
VEHICLES_TS = 1793179082  # header timestamp of fixtures/nta_vehicles.pb.gz (2026-10-28)


@pytest.fixture
def aws(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    monkeypatch.setenv("AWS_DEFAULT_REGION", "eu-north-1")
    monkeypatch.setenv("DATA_BUCKET", "data")
    monkeypatch.setenv("NTA_API_KEY_PARAM", "/commuteer/nta_api_key")
    monkeypatch.setenv("POLL_WINDOW_S", "1")  # one poll per source, no waiting
    monkeypatch.delenv("NTA_API_KEY", raising=False)
    handlers._sink.cache_clear()
    handlers._clear_key_cache()
    handlers._feed_cache.clear()
    handlers._vehicle_cache.clear()
    handlers._manifest_cache.clear()
    monkeypatch.setattr(handlers, "_wall_clock", lambda: float(VEHICLES_TS))
    with mock_aws():
        boto3.client("s3").create_bucket(
            Bucket="data", CreateBucketConfiguration={"LocationConstraint": "eu-north-1"}
        )
        yield
    handlers._sink.cache_clear()
    handlers._clear_key_cache()


def _set_key(value: str) -> None:
    boto3.client("ssm").put_parameter(
        Name="/commuteer/nta_api_key", Value=value, Type="SecureString"
    )


def test_poll_skips_nta_while_key_is_placeholder(
    aws: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    _set_key("CHANGE_ME")
    monkeypatch.setattr(handlers, "fetch", FakeFetcher({"irishrail": b"<xml/>"}))
    assert handlers.poll({}, None) == {"ok": 1, "failed": 0}


def test_poll_uses_key_from_ssm(aws: None, monkeypatch: pytest.MonkeyPatch) -> None:
    _set_key("real-key")
    fetcher = FakeFetcher({"irishrail": b"<xml/>", "nationaltransport": b"\x08\x01"})
    monkeypatch.setattr(handlers, "fetch", fetcher)
    assert handlers.poll({}, None) == {"ok": 3, "failed": 0}
    assert {"x-api-key": "real-key"} in [headers for _, headers in fetcher.calls]


def test_poll_raises_when_everything_fails(
    aws: None, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _set_key("CHANGE_ME")
    monkeypatch.setattr(handlers, "fetch", FakeFetcher({"irishrail": FetchError("down")}))
    with pytest.raises(RuntimeError):
        handlers.poll({}, None)
    events = [json.loads(line)["event"] for line in capsys.readouterr().out.splitlines()]
    assert events == ["poll_error", "poll_done"]


def test_key_is_reread_after_ttl(aws: None) -> None:
    now = [0.0]
    _set_key("CHANGE_ME")
    assert handlers._nta_api_key(clock=lambda: now[0]) is None
    boto3.client("ssm").put_parameter(
        Name="/commuteer/nta_api_key", Value="new-key", Type="SecureString", Overwrite=True
    )
    now[0] = handlers.KEY_TTL_S - 1
    assert handlers._nta_api_key(clock=lambda: now[0]) is None  # still cached
    now[0] = handlers.KEY_TTL_S + 1
    assert handlers._nta_api_key(clock=lambda: now[0]) == "new-key"


def _put_feed(name: str = "nta_trip_updates.pb.gz") -> None:
    data = (FIXTURES / name).read_bytes()
    boto3.client("s3").put_object(Bucket="data", Key="latest/nta_trip_updates.pb.gz", Body=data)


def _put_vehicles() -> dict[str, object]:
    """Upload the vehicle fixture; returns its fixes that are fresh at VEHICLES_TS."""
    from commuteer.buses.gtfsrt import decode_vehicle_positions

    raw = (FIXTURES / "nta_vehicles.pb.gz").read_bytes()
    boto3.client("s3").put_object(Bucket="data", Key="latest/nta_vehicles.pb.gz", Body=raw)
    _, fixes = decode_vehicle_positions(gzip.decompress(raw))
    return {k: v for k, v in fixes.items() if VEHICLES_TS - v.t <= handlers.MAX_FIX_AGE_S}


def test_bus_live_returns_requested_trips(aws: None) -> None:
    handlers._feed_cache.clear()
    _put_feed()
    out = handlers.bus_live({"queryStringParameters": {"trips": "5940_99651,not-a-trip"}}, None)
    body = json.loads(out["body"])
    assert out["statusCode"] == 200
    assert set(body["trips"]) == {"5940_99651"}  # route 466, Athlone 07:30
    stops = body["trips"]["5940_99651"]["stops"]
    assert [stops[0][1], stops[0][2]] == ["8290B1520801", -40]  # Ballymahon, 40 s early


def test_bus_live_rejects_empty_request(aws: None) -> None:
    assert handlers.bus_live({"queryStringParameters": None}, None)["statusCode"] == 400


def test_bus_live_reports_missing_feed(aws: None) -> None:
    handlers._feed_cache.clear()
    out = handlers.bus_live({"queryStringParameters": {"trips": "x"}}, None)
    assert out["statusCode"] == 503


def test_bus_live_adds_vehicle_positions(aws: None) -> None:
    _put_feed()
    fixes: dict[str, Any] = _put_vehicles()
    trip = next(iter(fixes))
    out = handlers.bus_live({"queryStringParameters": {"trips": f"{trip},5940_99651"}}, None)
    body = json.loads(out["body"])
    vehicle = body["vehicles"][trip]
    assert set(vehicle) == {"date", "lat", "lon", "t", "seq", "status", "bearing"}
    assert 51 < vehicle["lat"] < 56 and -11 < vehicle["lon"] < -5  # Ireland
    assert vehicle["t"] == fixes[trip].t


def test_bus_live_works_without_vehicle_feed(aws: None) -> None:
    handlers._feed_cache.clear()
    handlers._vehicle_cache.clear()
    _put_feed()
    body = json.loads(
        handlers.bus_live({"queryStringParameters": {"trips": "5940_99651"}}, None)["body"]
    )
    assert body["vehicles"] == {} and "5940_99651" in body["trips"]


def test_bus_live_bbox_returns_vehicles_in_viewport(aws: None) -> None:
    _put_feed()
    fixes: dict[str, Any] = _put_vehicles()
    sample = next(iter(fixes.values()))
    bbox = f"{sample.lat - 0.1},{sample.lon - 0.1},{sample.lat + 0.1},{sample.lon + 0.1}"
    out = handlers.bus_live({"queryStringParameters": {"bbox": bbox}}, None)
    assert out["statusCode"] == 200
    body = json.loads(out["body"])
    assert sample.trip_id in body["vehicles"]


def test_bus_live_rejects_invalid_bbox(aws: None) -> None:
    out = handlers.bus_live({"queryStringParameters": {"bbox": "54, -7, 53, -8"}}, None)
    assert out["statusCode"] == 400
    out2 = handlers.bus_live({"queryStringParameters": {"bbox": "not-a-bbox"}}, None)
    assert out2["statusCode"] == 400


def test_bus_live_rejects_oversized_bbox(aws: None) -> None:
    out = handlers.bus_live({"queryStringParameters": {"bbox": "52,-9,54.5,-7"}}, None)
    assert out["statusCode"] == 400 and "too large" in json.loads(out["body"])["error"]
    out = handlers.bus_live({"queryStringParameters": {"bbox": "53,-9.5,54,-7"}}, None)
    assert out["statusCode"] == 400  # 2.5 deg of longitude
    _put_feed()
    out = handlers.bus_live({"queryStringParameters": {"bbox": "53,-8,55,-6"}}, None)
    assert out["statusCode"] == 200  # exactly 2 x 2 is allowed


def test_bus_live_reports_vehicle_feed_timestamp(aws: None) -> None:
    _put_feed()
    _put_vehicles()
    body = json.loads(
        handlers.bus_live({"queryStringParameters": {"trips": "5940_99651"}}, None)["body"]
    )
    assert body["vehicles_timestamp"] == VEHICLES_TS
    assert isinstance(body["feed_timestamp"], int)


def test_bus_live_vehicles_timestamp_null_without_feed(aws: None) -> None:
    _put_feed()
    body = json.loads(
        handlers.bus_live({"queryStringParameters": {"trips": "5940_99651"}}, None)["body"]
    )
    assert body["vehicles_timestamp"] is None


def test_phantom_vehicles_are_dropped(aws: None, monkeypatch: pytest.MonkeyPatch) -> None:
    from commuteer.buses.gtfsrt import decode_vehicle_positions

    _put_vehicles()
    raw = gzip.decompress((FIXTURES / "nta_vehicles.pb.gz").read_bytes())
    _, every = decode_vehicle_positions(raw)
    _, fresh = handlers._latest_vehicles()
    stale = {k for k, v in every.items() if VEHICLES_TS - v.t > handlers.MAX_FIX_AGE_S}
    assert stale and fresh  # the fixture has both
    assert set(fresh) == set(every) - stale

    # A day later the same fixes belong to yesterday's service: still running (after midnight)
    # only if fresh, which they are not.
    monkeypatch.setattr(handlers, "_wall_clock", lambda: float(VEHICLES_TS + 86_400))
    assert handlers._latest_vehicles()[1] == {}


def test_drop_phantoms_checks_service_date() -> None:
    from commuteer.buses.gtfsrt import VehicleFix

    now = 1793179082.0  # 2026-10-28 11:58 Irish time

    def fix(start_date: str, age: int = 30) -> VehicleFix:
        return VehicleFix("t", start_date, 53.3, -6.2, int(now) - age, None, None, None)

    keep = handlers._drop_phantoms
    assert keep({"a": fix("20261028")}, now)
    assert keep({"a": fix("20261027")}, now)  # yesterday's late-night trip
    assert not keep({"a": fix("20261026")}, now)
    assert not keep({"a": fix("20261029")}, now)
    assert not keep({"a": fix("")}, now)
    assert not keep({"a": fix("20261028", age=601)}, now)
    assert keep({"a": fix("20261028", age=600)}, now)


def test_bus_live_etag_and_304(aws: None) -> None:
    _put_feed()
    _put_vehicles()
    event: dict[str, Any] = {"queryStringParameters": {"trips": "5940_99651"}}
    first = handlers.bus_live(event, None)
    etag = first["headers"]["etag"]
    assert first["statusCode"] == 200 and etag.startswith('"')
    again = handlers.bus_live({**event, "headers": {"If-None-Match": etag}}, None)
    assert again["statusCode"] == 304 and again["body"] == ""
    assert again["headers"]["etag"] == etag
    weak = handlers.bus_live({**event, "headers": {"if-none-match": f'"x", W/{etag}'}}, None)
    assert weak["statusCode"] == 304
    other = handlers.bus_live(
        {"queryStringParameters": {"trips": "other"}, "headers": {"if-none-match": etag}}, None
    )
    assert other["statusCode"] == 200 and other["headers"]["etag"] != etag  # params differ


def test_bus_live_etag_changes_with_feed(aws: None) -> None:
    _put_feed()
    event: dict[str, Any] = {"queryStringParameters": {"trips": "5940_99651"}}
    before = handlers.bus_live(event, None)["headers"]["etag"]
    handlers._vehicle_cache.clear()
    _put_vehicles()  # vehicle feed timestamp appears
    after = handlers.bus_live(event, None)["headers"]["etag"]
    assert before != after


def test_bus_history_exports_app_data(
    aws: None,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
) -> None:
    import commuteer.buses.history as history

    s3 = boto3.client("s3")
    s3.put_object(Bucket="data", Key="bronze/gtfs_static/date=2026-10-27/gtfs.zip", Body=b"zip")
    s3.put_object(
        Bucket="data",
        Key=handlers.MANIFEST_KEY,
        Body=json.dumps({"pack": {"version": "p1", "etag": "e", "bytes": 1}}).encode(),
    )
    calls: list[date] = []

    def fake_build_day(sink: object, day: date, zips: Iterable[Path]) -> dict[str, int]:
        calls.append(day)
        assert [p.read_bytes() for p in zips] == [b"zip"]
        return {"trips": 0, "stop_times": 0, "examples": 0}

    monkeypatch.setattr(history, "build_day", fake_build_day)
    monkeypatch.setattr(handlers, "Path", lambda p: tmp_path / "gtfs.zip")
    handlers.bus_history({"date": "2026-10-28"}, None)
    out = handlers.app_data({"date": "2026-10-28"}, None)
    assert calls == [date(2026, 10, 28)]
    assert set(out["app_data"]) == {"bands", "segments"}
    manifest = json.loads(s3.get_object(Bucket="data", Key=handlers.MANIFEST_KEY)["Body"].read())
    assert manifest["pack"] == {"version": "p1", "etag": "e", "bytes": 1}  # preserved
    for part in ("bands", "segments"):
        entry = manifest[part]
        assert entry["version"] == out["app_data"][part]
        assert entry["version"].startswith("20261028-")
        body = s3.get_object(Bucket="data", Key=entry["key"])["Body"].read()
        assert len(body) == entry["bytes"] and json.loads(gzip.decompress(body))["format"]
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert [e["event"] for e in events] == ["bus_history_done", "bands_export_done"]

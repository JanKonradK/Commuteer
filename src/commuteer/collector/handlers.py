"""AWS Lambda entry points. Each is triggered by an EventBridge Scheduler schedule."""

from __future__ import annotations

import base64
import gzip
import hashlib
import json
import logging
import os
import re
import time
from collections.abc import Callable, Iterator
from dataclasses import asdict
from datetime import UTC, date, datetime, timedelta
from functools import cache
from pathlib import Path
from typing import Any

from commuteer.buses.gtfsrt import (
    TripDelay,
    VehicleFix,
    decode_trip_updates,
    decode_vehicle_positions,
)
from commuteer.collector import gtfs_static, irish_rail
from commuteer.collector.config import build_sources
from commuteer.collector.http import fetch
from commuteer.collector.keys import latest_key
from commuteer.collector.poller import run_window
from commuteer.collector.storage import S3Sink

logging.getLogger().setLevel(logging.INFO)
log = logging.getLogger(__name__)

PLACEHOLDER_KEY = "CHANGE_ME"


def _emit(event: str, **fields: Any) -> None:
    """One JSON line per event, so CloudWatch metric filters can match on fields."""
    print(json.dumps({"event": event, **fields}, default=str))


@cache
def _sink() -> S3Sink:
    return S3Sink(os.environ["DATA_BUCKET"])


# Warm Lambda containers live for hours, so the key is re-read every few minutes.
# That way adding or rotating the key takes effect without a redeploy.
KEY_TTL_S = 300
_key_cache: dict[str, Any] = {}


def _clear_key_cache() -> None:
    _key_cache.clear()


def _nta_api_key(clock: Callable[[], float] = time.monotonic) -> str | None:
    if key := os.environ.get("NTA_API_KEY"):
        return key
    param = os.environ.get("NTA_API_KEY_PARAM")
    if not param:
        return None
    if _key_cache and clock() - _key_cache["fetched_at"] < KEY_TTL_S:
        cached: str | None = _key_cache["value"]
        return cached
    import boto3

    value = boto3.client("ssm").get_parameter(Name=param, WithDecryption=True)
    raw = value["Parameter"].get("Value", "")
    key = None if raw in ("", PLACEHOLDER_KEY) else raw
    _key_cache.update(value=key, fetched_at=clock())
    return key


def poll(event: dict[str, Any], context: Any) -> dict[str, Any]:
    sources = build_sources(_nta_api_key())
    window_s = int(os.environ.get("POLL_WINDOW_S", "60"))
    results = run_window(sources, _sink(), fetch, window_s=window_s)
    for r in results:
        if r.error:
            _emit("poll_error", source=r.source, error=r.error)
    ok = sum(1 for r in results if r.error is None)
    _emit("poll_done", ok=ok, failed=len(results) - ok, sources=[s.name for s in sources])
    if ok == 0:
        # Fail the invocation so the Lambda Errors alarm fires.
        raise RuntimeError("every poll in this window failed")
    return {"ok": ok, "failed": len(results) - ok}


def _yesterday_in_ireland() -> date:
    # The nightly jobs run from 02:30 Irish time, when the UTC date always equals the Irish date
    # (Ireland is UTC+0 or UTC+1). Avoids zoneinfo, as Lambda images may lack tzdata.
    return datetime.now(UTC).date() - timedelta(days=1)


def rail_movements(event: dict[str, Any], context: Any) -> dict[str, Any]:
    service_date = date.fromisoformat(event["date"]) if "date" in event else _yesterday_in_ireland()
    summary = irish_rail.collect_movements(_sink(), fetch, service_date)
    _emit("rail_movements_done", **asdict(summary))
    return asdict(summary) | {"service_date": service_date.isoformat()}


def gtfs_snapshot(event: dict[str, Any], context: Any) -> dict[str, Any]:
    key = gtfs_static.snapshot(_sink(), datetime.now(UTC).date(), tmp_dir=Path("/tmp"))
    _emit("gtfs_snapshot_done", changed=key is not None, key=key)
    return {"changed": key is not None, "key": key}


# --- Live bus delays (Lambda function URL) -----------------------------------------------

MAX_TRIPS_PER_REQUEST = 50
MAX_BBOX_VEHICLES = 250
MAX_BBOX_SPAN_DEG = 2.0  # wider viewports would return most of the country
MAX_FIX_AGE_S = 600  # older GPS fixes are buses that stopped reporting ("phantoms")
FEED_CACHE_S = 10  # the collector refreshes the feeds every 60 s
_feed_cache: dict[str, Any] = {}
_vehicle_cache: dict[str, Any] = {}
_wall_clock: Callable[[], float] = time.time  # patched in tests


def _latest_trip_updates(
    clock: Callable[[], float] = time.monotonic,
) -> tuple[int, dict[str, TripDelay]]:
    """Decode the newest bus feed snapshot, reusing it briefly across requests."""
    if _feed_cache and clock() - _feed_cache["at"] < FEED_CACHE_S:
        cached: tuple[int, dict[str, TripDelay]] = _feed_cache["feed"]
        return cached
    raw = gzip.decompress(_sink().get(latest_key("nta_trip_updates", "pb")))
    feed = decode_trip_updates(raw)
    _feed_cache.update(at=clock(), feed=feed)
    return feed


def _service_dates(now: float) -> set[str]:
    """Today's and yesterday's GTFS service dates in Ireland (late buses run past midnight)."""
    from commuteer.buses.history import ireland_time

    today = ireland_time(now).date()
    return {d.strftime("%Y%m%d") for d in (today, today - timedelta(days=1))}


def _drop_phantoms(fixes: dict[str, VehicleFix], now: float) -> dict[str, VehicleFix]:
    """Drop fixes older than MAX_FIX_AGE_S or for trips not running today/yesterday."""
    dates = _service_dates(now)
    return {
        tid: v for tid, v in fixes.items() if now - v.t <= MAX_FIX_AGE_S and v.start_date in dates
    }


def _latest_vehicles(
    clock: Callable[[], float] = time.monotonic,
) -> tuple[int | None, dict[str, VehicleFix]]:
    """(feed timestamp, newest live bus positions by trip).

    (None, {}) if the snapshot is missing or unreadable. Phantom fixes are dropped."""
    if _vehicle_cache and clock() - _vehicle_cache["at"] < FEED_CACHE_S:
        timestamp: int | None = _vehicle_cache["timestamp"]
        fixes: dict[str, VehicleFix] = _vehicle_cache["fixes"]
    else:
        try:
            raw = gzip.decompress(_sink().get(latest_key("nta_vehicles", "pb")))
            timestamp, fixes = decode_vehicle_positions(raw)
        except Exception as e:  # positions are a bonus: delays still work without them
            _emit("bus_vehicles_error", error=str(e))
            timestamp, fixes = None, {}
        _vehicle_cache.update(at=clock(), timestamp=timestamp, fixes=fixes)
    return timestamp, _drop_phantoms(fixes, _wall_clock())


def _vehicle_json(v: VehicleFix) -> dict[str, Any]:
    bearing = None if v.bearing is None else round(v.bearing)
    return {
        "date": v.start_date,
        "lat": round(v.lat, 5),
        "lon": round(v.lon, 5),
        "t": v.t,
        "seq": v.stop_sequence,
        "status": v.status,
        "bearing": bearing,
    }


def _response(
    status: int, body: dict[str, Any], max_age: int = 0, etag: str | None = None
) -> dict[str, Any]:
    headers = {
        "content-type": "application/json",
        "cache-control": f"public, max-age={max_age}" if max_age else "no-store",
    }
    if etag:
        headers["etag"] = etag
    return {
        "statusCode": status,
        "headers": headers,
        "body": json.dumps(body, separators=(",", ":")),
    }


def _not_modified(etag: str, cache_control: str) -> dict[str, Any]:
    return {
        "statusCode": 304,
        "headers": {"etag": etag, "cache-control": cache_control},
        "body": "",
    }


def _header(event: dict[str, Any], name: str) -> str:
    for k, v in (event.get("headers") or {}).items():
        if k.lower() == name:
            return str(v)
    return ""


def _etag_matches(if_none_match: str, etag: str) -> bool:
    """RFC 9110 weak comparison against an If-None-Match list."""
    want = etag.removeprefix("W/").strip('"')
    for tag in if_none_match.split(","):
        tag = tag.strip()
        if tag == "*" or tag.removeprefix("W/").strip('"') == want:
            return True
    return False


def _sha1(data: bytes) -> str:
    return hashlib.sha1(data, usedforsecurity=False).hexdigest()


def _parse_bbox(raw: str) -> tuple[float, float, float, float] | None:
    """Parse 'minLat,minLon,maxLat,maxLon' into validated bounds."""
    parts = raw.split(",")
    if len(parts) != 4:
        return None
    try:
        min_lat, min_lon, max_lat, max_lon = (float(p) for p in parts)
    except ValueError:
        return None
    if not (-90 <= min_lat < max_lat <= 90 and -180 <= min_lon < max_lon <= 180):
        return None
    return (min_lat, min_lon, max_lat, max_lon)


def _bbox_too_large(bbox: tuple[float, float, float, float]) -> bool:
    min_lat, min_lon, max_lat, max_lon = bbox
    return max_lat - min_lat > MAX_BBOX_SPAN_DEG or max_lon - min_lon > MAX_BBOX_SPAN_DEG


def _trip_json(trip: TripDelay) -> dict[str, Any]:
    return {
        "date": trip.start_date,
        "canceled": trip.canceled,
        # [stop_sequence, stop_id, arrival_delay_s, departure_delay_s, skipped]
        "stops": [
            [s.stop_sequence, s.stop_id, s.arrival_delay_s, s.departure_delay_s, s.skipped]
            for s in trip.stops
        ],
    }


def bus_live(event: dict[str, Any], context: Any) -> dict[str, Any]:
    """GET ?trips=ID1,ID2 or ?bbox=minLat,minLon,maxLat,maxLon -> live delays and GPS positions.

    Reads the snapshot the poller already saved, so phones never call the
    Transport for Ireland API (or need its key) themselves.
    """
    params = event.get("queryStringParameters") or {}
    if params.get("data"):
        return _app_data(event, params)
    raw_bbox = (params.get("bbox") or "").strip()
    wanted = [t for t in (params.get("trips") or "").split(",") if t][:MAX_TRIPS_PER_REQUEST]
    if not wanted and not raw_bbox:
        return _response(
            400, {"error": "pass ?trips=TRIP_ID,... or ?bbox=minLat,minLon,maxLat,maxLon"}
        )
    bbox = _parse_bbox(raw_bbox) if raw_bbox else None
    if raw_bbox and bbox is None:
        return _response(400, {"error": "invalid bbox: expected minLat,minLon,maxLat,maxLon"})
    if bbox is not None and _bbox_too_large(bbox):
        span = f"{MAX_BBOX_SPAN_DEG:g} x {MAX_BBOX_SPAN_DEG:g}"
        return _response(400, {"error": f"bbox too large: at most {span} deg"})
    try:
        timestamp, trips = _latest_trip_updates()
    except Exception as e:  # missing or unreadable snapshot: report it, don't crash
        _emit("bus_live_error", error=str(e))
        return _response(503, {"error": "live bus data unavailable"})
    vehicles_timestamp, vehicles = _latest_vehicles()
    # Same feeds + same query = same body: let clients revalidate for free.
    state = json.dumps([timestamp, vehicles_timestamp, sorted(params.items())]).encode()
    etag = f'"{_sha1(state)[:32]}"'
    if _etag_matches(_header(event, "if-none-match"), etag):
        return _not_modified(etag, "public, max-age=10")
    if bbox is not None:
        min_lat, min_lon, max_lat, max_lon = bbox
        in_box = [
            (tid, v)
            for tid, v in vehicles.items()
            if min_lat <= v.lat <= max_lat and min_lon <= v.lon <= max_lon
        ]
        in_box.sort(key=lambda item: item[1].t, reverse=True)
        in_box = in_box[:MAX_BBOX_VEHICLES]
        box_ids = [tid for tid, _ in in_box]
        all_ids = list(dict.fromkeys([*wanted, *box_ids]))
        positions = {tid: _vehicle_json(vehicles[tid]) for tid in all_ids if tid in vehicles}
        found = {tid: _trip_json(trips[tid]) for tid in all_ids if tid in trips}
    else:
        found = {t: _trip_json(trips[t]) for t in wanted if t in trips}
        # Where each requested bus is now, for "3 stops away" and the map.
        positions = {t: _vehicle_json(vehicles[t]) for t in wanted if t in vehicles}
    body = {
        "feed_timestamp": timestamp,
        "vehicles_timestamp": vehicles_timestamp,
        "trips": found,
        "vehicles": positions,
    }
    return _response(200, body, max_age=10, etag=etag)


# --- Versioned app data bundle (pack, shapes, bands, segments) ----------------------------

APP_DATA_PREFIX = "gold/app-data"
MANIFEST_KEY = f"{APP_DATA_PREFIX}/manifest.json"
DATA_PARTS = ("pack", "shapes", "bands", "segments", "rail")
# Function URL responses are capped at 6 MB; base64 adds a third, so parts stay below 4 MB.
MAX_PART_BYTES = 4 * 1024 * 1024
IMMUTABLE = "public, max-age=31536000, immutable"
MANIFEST_CACHE_S = 60
_VERSION_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
_manifest_cache: dict[str, Any] = {}


def part_key(part: str, version: str) -> str:
    return f"{APP_DATA_PREFIX}/{part}/{version}.json"


def _load_manifest(clock: Callable[[], float] = time.monotonic) -> dict[str, Any]:
    if _manifest_cache and clock() - _manifest_cache["at"] < MANIFEST_CACHE_S:
        cached: dict[str, Any] = _manifest_cache["manifest"]
        return cached
    manifest: dict[str, Any] = json.loads(_sink().get(MANIFEST_KEY))
    _manifest_cache.update(at=clock(), manifest=manifest)
    return manifest


def _app_data(event: dict[str, Any], params: dict[str, str]) -> dict[str, Any]:
    """GET ?data=manifest, or ?data=<part>&v=<version> -> that part, gzipped and immutable."""
    part = params["data"]
    try:
        manifest = _load_manifest()
    except Exception as e:
        _emit("app_data_error", part=part, error=str(e))
        manifest = {}
    if part == "manifest":
        if not manifest:
            return _response(404, {"error": "no app data published yet"})
        public = {
            p: {k: entry[k] for k in ("version", "etag", "bytes") if k in entry}
            for p, entry in manifest.items()
            if p in DATA_PARTS and isinstance(entry, dict)
        }
        raw = json.dumps(public, separators=(",", ":"), sort_keys=True).encode()
        etag = f'"{_sha1(raw)}"'
        if _etag_matches(_header(event, "if-none-match"), etag):
            return _not_modified(etag, "public, max-age=300")
        return _response(200, public, max_age=300, etag=etag)
    if part not in DATA_PARTS:
        return _response(400, {"error": f"data must be manifest or one of {', '.join(DATA_PARTS)}"})
    version = params.get("v") or ""
    if not _VERSION_RE.match(version):
        return _response(400, {"error": "pass &v=<version> from the manifest"})
    entry = manifest.get(part)
    key = (
        entry["key"]
        if isinstance(entry, dict) and entry.get("version") == version and entry.get("key")
        else part_key(part, version)
    )
    try:
        blob = _sink().get(key)
    except Exception as e:
        _emit("app_data_missing", part=part, version=version, error=str(e))
        return _response(404, {"error": f"{part} version {version} not found"})
    if blob[:2] != b"\x1f\x8b":  # stored plain: compress on the way out
        blob = gzip.compress(blob, mtime=0)
    if len(blob) >= MAX_PART_BYTES:
        _emit("app_data_too_large", part=part, version=version, bytes=len(blob))
        return _response(413, {"error": f"{part} is too large to serve"})
    etag = f'"{_sha1(blob)}"'
    if _etag_matches(_header(event, "if-none-match"), etag):
        return _not_modified(etag, IMMUTABLE)
    return {
        "statusCode": 200,
        "headers": {
            "content-type": "application/json",
            "content-encoding": "gzip",
            "cache-control": IMMUTABLE,
            "etag": etag,
        },
        "isBase64Encoded": True,
        "body": base64.b64encode(blob).decode("ascii"),
    }


def publish_part(sink: Any, part: str, payload: dict[str, Any], day: date) -> dict[str, Any]:
    """Write one gzipped, content-addressed app data part; returns its manifest entry."""
    body = gzip.compress(json.dumps(payload, separators=(",", ":")).encode(), mtime=0)
    if len(body) >= MAX_PART_BYTES:
        raise ValueError(f"{part} is {len(body):,} bytes gzipped; the limit is {MAX_PART_BYTES:,}")
    sha = _sha1(body)
    version = f"{day:%Y%m%d}-{sha[:10]}"
    key = part_key(part, version)
    sink.put(key, body)
    return {"version": version, "etag": sha, "bytes": len(body), "key": key}


def export_app_data(sink: Any, day: date) -> dict[str, Any]:
    """Rebuild bands + segments from the last 28 days of silver history and publish them.

    Other manifest entries (pack, shapes) are kept as they are."""
    from commuteer.buses.bands import bands_from_sink
    from commuteer.buses.segments import segments_from_sink

    bands = bands_from_sink(sink, day)
    segments = segments_from_sink(sink, day)
    entries = {
        "bands": publish_part(sink, "bands", bands, day),
        "segments": publish_part(sink, "segments", segments, day),
    }
    manifest: dict[str, Any] = {}
    if sink.exists(MANIFEST_KEY):
        try:
            manifest = json.loads(sink.get(MANIFEST_KEY))
        except ValueError as e:
            _emit("app_data_manifest_unreadable", error=str(e))
    manifest.update(entries)
    sink.put(MANIFEST_KEY, json.dumps(manifest, indent=1, sort_keys=True).encode())
    _emit(
        "bands_export_done",
        date=day.isoformat(),
        bands_days=bands["days"],
        bands_rows=bands["rows"],
        bands_routes=len(bands["routes"]),
        segments_rows=segments["rows"],
        segments_routes=len(segments["routes"]),
        **{f"{p}_version": e["version"] for p, e in entries.items()},
        **{f"{p}_bytes": e["bytes"] for p, e in entries.items()},
    )
    return entries


# --- Nightly bus history (actual stop times from GPS + scored live predictions) -----------


def bus_history(event: dict[str, Any], context: Any) -> dict[str, Any]:
    from commuteer.buses.history import build_day, timetable_keys

    day = date.fromisoformat(event["date"]) if "date" in event else _yesterday_in_ireland()
    sink = _sink()
    keys = timetable_keys(sink, day)
    if not keys:
        raise RuntimeError("no timetable snapshot in S3 yet")

    def timetables() -> Iterator[Path]:
        gtfs = Path("/tmp/gtfs.zip")
        for key in keys:  # one on disk at a time, downloaded only if it's needed
            gtfs.write_bytes(sink.get(key))
            yield gtfs

    stats = build_day(sink, day, timetables())
    _emit("bus_history_done", date=day.isoformat(), **stats)
    return {"date": day.isoformat(), **stats}


def app_timetable(event: dict[str, Any], context: Any) -> dict[str, Any]:
    """Publish today's bus and train timetable for the app.

    TFI renumbers its trips every few days. Live delays and positions are looked up by trip
    ID, so a phone with an old timetable finds no live buses at all."""
    from commuteer.buses.history import timetable_keys
    from commuteer.buses.pack import build_bundle, build_rail, publish_bundle

    today = date.fromisoformat(event["date"]) if "date" in event else datetime.now(UTC).date()
    sink = _sink()
    keys = timetable_keys(sink, today)
    if not keys:
        raise RuntimeError("no timetable snapshot in S3 yet")
    gtfs = Path("/tmp/gtfs.zip")
    gtfs.write_bytes(sink.get(keys[0]))
    pack, shapes = build_bundle(gtfs, start=today)
    rail = build_rail(gtfs, start=today)
    if not pack["trips"] or not rail["trips"]:
        raise RuntimeError("the timetable snapshot has no buses or no trains")
    entries = publish_bundle(sink, pack, shapes, today, rail=rail)
    result = {
        "date": today.isoformat(),
        "routes": len(pack["routes"]),
        "bus_trips": len(pack["trips"]),
        "train_trips": len(rail["trips"]),
        "app_data": {p: e["version"] for p, e in entries.items()},
    }
    _emit("app_timetable_done", **result)
    return result


def app_data(event: dict[str, Any], context: Any) -> dict[str, Any]:
    """Refresh the app's bands and segments. Its own job, so it can't cost a day of history."""
    day = date.fromisoformat(event["date"]) if "date" in event else _yesterday_in_ireland()
    entries = export_app_data(_sink(), day)
    return {"date": day.isoformat(), "app_data": {p: e["version"] for p, e in entries.items()}}

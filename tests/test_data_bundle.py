"""Versioned app data bundle: publishing parts, the manifest, and serving them."""

from __future__ import annotations

import base64
import gzip
import hashlib
import json
from collections.abc import Iterator
from datetime import date
from pathlib import Path
from typing import Any

import boto3
import pytest
from moto import mock_aws

from commuteer.collector import handlers
from commuteer.collector.storage import LocalSink, S3Sink


@pytest.fixture
def aws(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    monkeypatch.setenv("AWS_DEFAULT_REGION", "eu-north-1")
    monkeypatch.setenv("DATA_BUCKET", "data")
    handlers._sink.cache_clear()
    handlers._manifest_cache.clear()
    with mock_aws():
        boto3.client("s3").create_bucket(
            Bucket="data", CreateBucketConfiguration={"LocationConstraint": "eu-north-1"}
        )
        yield
    handlers._sink.cache_clear()
    handlers._manifest_cache.clear()


def _get(params: dict[str, str], headers: dict[str, str] | None = None) -> dict[str, Any]:
    return handlers.bus_live({"queryStringParameters": params, "headers": headers or {}}, None)


def _publish(day: date = date(2026, 12, 9)) -> dict[str, Any]:
    sink = S3Sink("data")
    entries = {
        "bands": handlers.publish_part(sink, "bands", {"format": "b", "routes": {}}, day),
        "pack": handlers.publish_part(sink, "pack", {"format": "p"}, day),
    }
    manifest = {**entries, "unrelated": "x"}
    sink.put(handlers.MANIFEST_KEY, json.dumps(manifest).encode())
    return entries


def test_publish_part_is_content_addressed(tmp_path: Path) -> None:
    sink = LocalSink(tmp_path)
    a = handlers.publish_part(sink, "bands", {"x": 1}, date(2026, 12, 9))
    b = handlers.publish_part(sink, "bands", {"x": 1}, date(2026, 12, 9))
    c = handlers.publish_part(sink, "bands", {"x": 2}, date(2026, 12, 9))
    assert a == b and a["version"] != c["version"]
    assert (
        a["version"].startswith("20261209-")
        and a["key"] == f"gold/app-data/bands/{a['version']}.json"
    )
    body = sink.get(a["key"])
    assert a["etag"] == hashlib.sha1(body).hexdigest() and a["bytes"] == len(body)
    assert json.loads(gzip.decompress(body)) == {"x": 1}


def test_publish_part_enforces_size_limit(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(handlers, "MAX_PART_BYTES", 10)
    with pytest.raises(ValueError, match="limit"):
        handlers.publish_part(LocalSink(tmp_path), "bands", {"x": 1}, date(2026, 12, 9))
    assert not list(tmp_path.rglob("*.json"))


def test_export_app_data_preserves_pack_and_shapes(tmp_path: Path) -> None:
    sink = LocalSink(tmp_path)
    old = {"pack": {"version": "p", "etag": "e", "bytes": 3}, "shapes": {"version": "s"}}
    sink.put(handlers.MANIFEST_KEY, json.dumps(old).encode())
    entries = handlers.export_app_data(sink, date(2026, 12, 9))
    manifest = json.loads(sink.get(handlers.MANIFEST_KEY))
    assert manifest["pack"] == old["pack"] and manifest["shapes"] == old["shapes"]
    assert manifest["bands"] == entries["bands"] and manifest["segments"] == entries["segments"]
    bands = json.loads(gzip.decompress(sink.get(entries["bands"]["key"])))
    assert bands["format"] == "commuteer-bus-bands/2" and bands["days"] == 0


def test_export_app_data_without_manifest(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    sink = LocalSink(tmp_path)
    handlers.export_app_data(sink, date(2026, 12, 9))
    assert set(json.loads(sink.get(handlers.MANIFEST_KEY))) == {"bands", "segments"}
    [line] = capsys.readouterr().out.splitlines()
    assert json.loads(line)["event"] == "bands_export_done"


def test_manifest_endpoint(aws: None) -> None:
    entries = _publish()
    out = _get({"data": "manifest"})
    assert out["statusCode"] == 200
    body = json.loads(out["body"])
    assert set(body) == {"bands", "pack"}  # only known parts, keys stripped
    assert body["bands"] == {k: entries["bands"][k] for k in ("version", "etag", "bytes")}
    etag = out["headers"]["etag"]
    assert out["headers"]["cache-control"] == "public, max-age=300"
    again = _get({"data": "manifest"}, {"If-None-Match": etag})
    assert again["statusCode"] == 304 and again["headers"]["etag"] == etag


def test_manifest_missing(aws: None) -> None:
    assert _get({"data": "manifest"})["statusCode"] == 404


def test_part_endpoint_streams_gzip(aws: None) -> None:
    entries = _publish()
    v = entries["bands"]["version"]
    out = _get({"data": "bands", "v": v})
    assert out["statusCode"] == 200 and out["isBase64Encoded"] is True
    h = out["headers"]
    assert h["content-encoding"] == "gzip"
    assert h["cache-control"] == "public, max-age=31536000, immutable"
    raw = base64.b64decode(out["body"])
    assert h["etag"] == f'"{hashlib.sha1(raw).hexdigest()}"' == f'"{entries["bands"]["etag"]}"'
    assert json.loads(gzip.decompress(raw)) == {"format": "b", "routes": {}}
    cached = _get({"data": "bands", "v": v}, {"if-none-match": h["etag"]})
    assert cached["statusCode"] == 304 and cached["body"] == ""
    assert cached["headers"]["cache-control"] == h["cache-control"]


def test_part_endpoint_serves_older_versions(aws: None) -> None:
    old = _publish(date(2026, 12, 8))["bands"]
    handlers.publish_part(S3Sink("data"), "bands", {"format": "new"}, date(2026, 12, 9))
    out = _get({"data": "bands", "v": old["version"]})
    assert out["statusCode"] == 200


def test_part_stored_plain_is_gzipped(aws: None) -> None:
    boto3.client("s3").put_object(
        Bucket="data", Key="gold/app-data/shapes/v1.json", Body=b'{"shapes":[]}'
    )
    out = _get({"data": "shapes", "v": "v1"})
    assert out["statusCode"] == 200
    assert gzip.decompress(base64.b64decode(out["body"])) == b'{"shapes":[]}'


@pytest.mark.parametrize(
    ("params", "status"),
    [
        ({"data": "secrets", "v": "1"}, 400),
        ({"data": "bands"}, 400),
        ({"data": "bands", "v": "../manifest"}, 400),
        ({"data": "bands", "v": "x" * 65}, 400),
        ({"data": "bands", "v": "nope"}, 404),
    ],
)
def test_part_endpoint_errors(aws: None, params: dict[str, str], status: int) -> None:
    _publish()
    assert _get(params)["statusCode"] == status


def test_part_too_large_is_refused(aws: None, monkeypatch: pytest.MonkeyPatch) -> None:
    v = _publish()["bands"]["version"]
    monkeypatch.setattr(handlers, "MAX_PART_BYTES", 10)
    assert _get({"data": "bands", "v": v})["statusCode"] == 413


def test_manifest_key_override(aws: None) -> None:
    """A manifest entry may point at any key (e.g. a pack written by another job)."""
    s3 = boto3.client("s3")
    s3.put_object(Bucket="data", Key="elsewhere/pack.json.gz", Body=gzip.compress(b"{}"))
    s3.put_object(
        Bucket="data",
        Key=handlers.MANIFEST_KEY,
        Body=json.dumps({"pack": {"version": "p9", "key": "elsewhere/pack.json.gz"}}).encode(),
    )
    assert _get({"data": "pack", "v": "p9"})["statusCode"] == 200


# --- Model provenance and conformal margin (commuteer.delays.train) -----------------------


def test_safe_margin_clamps_negative(caplog: pytest.LogCaptureFixture) -> None:
    train = pytest.importorskip("commuteer.delays.train")
    assert train.safe_margin(1.5) == 1.5
    assert train.safe_margin(0.0) == 0.0
    with caplog.at_level("WARNING"):
        assert train.safe_margin(-0.7) == 0.0
    assert "negative" in caplog.text


def test_export_for_app_adds_provenance(tmp_path: Path) -> None:
    train = pytest.importorskip("commuteer.delays.train")
    np = pytest.importorskip("numpy")
    pd = pytest.importorskip("pandas")
    from datetime import UTC, datetime

    from commuteer.delays.dataset import FEATURES_CATEGORICAL, FEATURES_NUMERIC

    class Fake:
        def export(self, margin: float) -> dict[str, object]:
            return {"format": "commuteer-quantile-net/1", "conformal_margin_min": margin}

        def predict_change(self, df: Any) -> Any:
            return np.zeros((len(df), 3))

    test = pd.DataFrame(
        {c: ["a"] * 30 for c in FEATURES_CATEGORICAL} | {c: [1.0] * 30 for c in FEATURES_NUMERIC}
    )
    out = tmp_path / "model.json"
    when = datetime(2026, 12, 10, 3, 0, tzinfo=UTC)
    train.export_for_app(Fake(), -0.4, test, out, train_rows=1234, mae_min=1.23456, trained_at=when)
    model = json.loads(out.read_text())
    assert model["trained_at"] == "2026-12-10T03:00:00+00:00"
    assert model["train_rows"] == 1234 and isinstance(model["train_rows"], int)
    assert model["mae_min"] == 1.2346
    assert model["conformal_margin_min"] == 0.0  # negative margin never shipped
    assert len(json.loads((tmp_path / "parity-cases.json").read_text())) == 25

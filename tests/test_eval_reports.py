from __future__ import annotations

from pathlib import Path

import pytest

from commuteer.buses import eta_eval, radius_eval
from commuteer.buses.eta_eval import Model, Row
from commuteer.buses.radius_eval import Point, Sample

# --- #341 radius calibration ---


def test_radius_port_matches_app_branches() -> None:
    # Stopped, fresh fix: 50 + 0.9 * age.
    assert radius_eval.radius_m("466", 20, speed_kmh=0) == 68
    # Town route, typical speed 8 m/s, age 60: 55 + 60*8*0.62 + 84*0.25 = 373.6.
    assert radius_eval.radius_m("A1", 60) == 374
    # Age is capped at 300 s and the radius at 1850 m out of town.
    assert radius_eval.radius_m("466", 10_000, speed_kmh=200) == 1850
    # A larger drift coefficient never shrinks the radius.
    assert radius_eval.radius_m("466", 90, drift_k=1.1) > radius_eval.radius_m("466", 90)


def test_samples_use_previous_pair_speed_and_skip_gaps() -> None:
    t0 = 1_793_000_000
    track = [
        Point("A1", 53.42, -7.94, t0),
        Point("A1", 53.4209, -7.94, t0 + 60),  # ~100 m in 60 s
        Point("A1", 53.4218, -7.94, t0 + 120),
        Point("A1", 53.43, -7.94, t0 + 120 + radius_eval.MAX_GAP_S + 1),  # too far apart
    ]
    xs = radius_eval.samples([track])
    assert len(xs) == 2
    assert xs[0].speed_kmh is None
    assert xs[1].speed_kmh == pytest.approx(6.0, rel=0.05)
    assert xs[0].error_m == pytest.approx(100, rel=0.02)
    assert xs[0].age_s == 60


def test_coverage_and_refit_reach_target() -> None:
    xs = [Sample("466", "midday", 60, None, e) for e in range(0, 1000, 10)]
    k = radius_eval.refit_drift_k(xs)
    assert radius_eval.coverage(xs, k) >= radius_eval.TARGET
    assert radius_eval.coverage(xs, round(k - 0.05, 2)) < radius_eval.TARGET
    assert radius_eval.coverage([]) != radius_eval.coverage([])  # nan


def test_radius_report_falls_back_to_fixture(tmp_path: Path) -> None:
    out = tmp_path / "radius.md"
    text = radius_eval.run(tmp_path / "missing", out)
    assert out.read_text(encoding="utf-8") == text
    assert "synthetic fixture" in text
    assert "| Route | Period |" in text
    assert "Refit drift coefficient" in text


# --- #342 ETA accuracy ---


def test_parse_rows_skips_incomplete() -> None:
    raw = [
        {"trip": "t1", "lead_target_min": "5", "tfi": "1.0", "gps_delay": "0.5",
         "gps_trend": "", "actual": "1.2"},
        {"trip": "t2", "lead_target_min": "5", "tfi": "", "gps_delay": "0.5", "actual": "1"},
        {"trip": "t3", "lead_target_min": "10", "tfi": "nan", "gps_delay": "0", "actual": "1"},
    ]  # fmt: skip
    rows = eta_eval.parse_rows(raw)
    assert rows == [Row("t1", 5, 1.0, 0.5, 0.0, 1.2)]


def test_split_keeps_trips_together() -> None:
    rows = [Row(f"t{i % 50}", lead, 0, 0, 0, 0) for i in range(200) for lead in (5, 10)]
    train, test = eta_eval.split(rows)
    assert len(train) + len(test) == len(rows)
    assert not {r.trip for r in train} & {r.trip for r in test}


def test_update_moves_towards_gps_and_gates_outliers() -> None:
    m = Model(alpha={5: 0.5}, innov_sigma={5: 1.0}, gain={5: 0.25})
    r = Row("t", 5, tfi=2.0, gps=1.0, trend=0.0, actual=0.0)
    assert m.alpha_beta(r) == pytest.approx(1.5)
    assert m.kalman(r) == pytest.approx(1.75)
    outlier = Row("t", 5, tfi=2.0, gps=-10.0, trend=0.0, actual=0.0)
    assert m.alpha_beta(outlier) == 2.0  # beyond 3 sigma: keep TFI


def test_fused_never_worse_than_tfi_on_fixture() -> None:
    res = eta_eval.evaluate(eta_eval.fixture_rows())
    assert res.mae["alpha_beta"]["all"] <= res.mae["tfi"]["all"] + 1e-9
    assert res.mae["tfi"]["all"] < res.mae["timetable"]["all"]
    for name in eta_eval.METHODS:
        assert 0.7 <= res.cover[name]["all"] <= 0.9
    assert res.adopt_kalman == (res.kalman_gain >= eta_eval.KALMAN_GAIN_REQUIRED)


def test_eta_report_has_decision_gate(tmp_path: Path) -> None:
    out = tmp_path / "eta.md"
    res = eta_eval.run(tmp_path / "missing", out)
    text = out.read_text(encoding="utf-8")
    assert "synthetic fixture" in text
    assert "Decision gate: alpha-beta vs Kalman" in text
    assert ("adopt Kalman" in text) == res.adopt_kalman
    assert "| **all** |" in text

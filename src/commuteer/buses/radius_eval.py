"""Uncertainty-radius calibration (#341).

Replays bus GPS history: at the moment the next fix arrives, the app would still be
showing the previous fix with an uncertainty circle from `busUncertaintyRadiusM`
(app/src/lib/realWorld.ts, ported below). The actual position error is the distance
between the previous fix and the new one. A calibrated radius covers ~80% of errors
per route and time-of-day period (acceptance: 75-85%).

The report also refits the drift coefficient (0.62 in the app) so overall coverage
lands on 80%.

    PYTHONPATH=src python -m commuteer.buses.radius_eval --data data

When local history has fewer than MIN_PAIRS usable fix pairs, a deterministic
synthetic fixture is replayed instead and the report says so.
"""

from __future__ import annotations

import argparse
import math
import random
from collections import defaultdict
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from pathlib import Path

from commuteer.buses.bands import PERIODS, period_of, route_short_name

TARGET = 0.80
ACCEPT = (0.75, 0.85)
MAX_GAP_S = 600  # pairs further apart are a different situation (bus lost GPS)
MIN_PAIRS = 200
MIN_GROUP = 300  # route/period groups smaller than this are folded into "other"
TOWN_ROUTES = {"A1", "A2", "ATH1"}
DRIFT_K = 0.62
EARTH_M = 6_371_000


def radius_m(
    route: str,
    gps_age_s: float,
    speed_kmh: float | None = None,
    status: int | None = None,
    spread_min: float = 3.0,
    weather_scale: float = 1.0,
    drift_k: float = DRIFT_K,
) -> float:
    """Port of busUncertaintyRadiusM (hasGps = true branch)."""
    town = route.upper() in TOWN_ROUTES
    spread = min(450.0, max(0.0, spread_min * (28 if town else 48)))
    age = max(0.0, gps_age_s)
    stopped = status == 1 or (speed_kmh is not None and speed_kmh < 2.5)
    default_mps = 8.0 if town else 15.0
    mps = default_mps if speed_kmh is None else max(2.5, min(26.0, speed_kmh / 3.6))
    if stopped and age <= 75:
        return float(round(max(55.0, (50 + age * 0.9) * weather_scale)))
    drift = min(age, 300.0) * mps * drift_k
    base = 55.0 if town else 75.0
    raw = (base + drift + spread * 0.25) * weather_scale
    return float(round(min(1050.0 if town else 1850.0, max(55.0, raw))))


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_M * math.asin(math.sqrt(h))


@dataclass(frozen=True)
class Point:
    route: str  # short name, e.g. "A1"
    lat: float
    lon: float
    t: int  # unix seconds


@dataclass(frozen=True)
class Sample:
    route: str
    period: str
    age_s: float
    speed_kmh: float | None
    error_m: float


def samples(tracks: Iterable[Sequence[Point]]) -> list[Sample]:
    """One sample per consecutive fix pair: radius inputs known at the old fix + true error."""
    from commuteer.buses.history import ireland_time

    out: list[Sample] = []
    for track in tracks:
        for i in range(1, len(track)):
            a, b = track[i - 1], track[i]
            age = b.t - a.t
            if age <= 0 or age > MAX_GAP_S:
                continue
            speed = None
            if i >= 2:
                p = track[i - 2]
                dt = a.t - p.t
                if 0 < dt <= MAX_GAP_S:
                    speed = haversine_m(p.lat, p.lon, a.lat, a.lon) / dt * 3.6
            local = ireland_time(a.t)
            period = period_of(local.hour + local.minute / 60, local.weekday())
            out.append(Sample(a.route, period, age, speed, haversine_m(a.lat, a.lon, b.lat, b.lon)))
    return out


def coverage(xs: Sequence[Sample], drift_k: float = DRIFT_K) -> float:
    if not xs:
        return float("nan")
    hit = sum(s.error_m <= radius_m(s.route, s.age_s, s.speed_kmh, drift_k=drift_k) for s in xs)
    return hit / len(xs)


def refit_drift_k(xs: Sequence[Sample], target: float = TARGET) -> float:
    """Smallest drift coefficient (0.05 steps) whose coverage reaches the target."""
    k = 0.05
    while k < 3.0 and coverage(xs, k) < target:
        k = round(k + 0.05, 2)
    return k


def groups(xs: Sequence[Sample]) -> dict[tuple[str, str], list[Sample]]:
    by: dict[tuple[str, str], list[Sample]] = defaultdict(list)
    for s in xs:
        by[(s.route, s.period)].append(s)
    out: dict[tuple[str, str], list[Sample]] = defaultdict(list)
    for (route, period), g in by.items():
        out[(route if len(g) >= MIN_GROUP else "other", period)].extend(g)
    return dict(out)


def fixture_tracks(n_trips: int = 60, seed: int = 341) -> list[list[Point]]:
    """Deterministic synthetic buses: cruise, stop, GPS jitter, irregular fix spacing."""
    rng = random.Random(seed)
    tracks = []
    t0 = 1_793_000_000  # 2026-10-26 (a Monday) morning UTC
    for k in range(n_trips):
        route = ["A1", "A2", "466", "20"][k % 4]
        lat, lon, t = 53.42, -7.94, t0 + k * 1800
        heading = rng.uniform(0, 2 * math.pi)
        track = []
        for _ in range(40):
            track.append(Point(route, lat, lon, t))
            dt = rng.choice([30, 30, 60, 60, 90, 120])
            v = 0.0 if rng.random() < 0.2 else rng.uniform(4, 14 if route.startswith("A") else 22)
            d = v * dt + rng.gauss(0, 12)
            heading += rng.gauss(0, 0.3)
            lat += d * math.cos(heading) / 111_320
            lon += d * math.sin(heading) / (111_320 * math.cos(math.radians(lat)))
            t += dt
        tracks.append(track)
    return tracks


def history_tracks(data: Path) -> list[list[Point]]:
    from commuteer.buses.history import load_fixes
    from commuteer.collector.storage import LocalSink

    sink = LocalSink(data)
    keys = [k for k in sink.list_keys("bronze/nta_vehicles/") if k.endswith(".gz")]
    fixes = load_fixes(sink.get(k) for k in keys)
    return [
        [Point(route_short_name(f.route_id), f.lat, f.lon, f.t) for f in track]
        for track in fixes.values()
    ]


def _pct(x: float) -> str:
    return "n/a" if math.isnan(x) else f"{x * 100:.1f}%"


def report(xs: Sequence[Sample], source: str) -> str:
    total = coverage(xs)
    k = refit_drift_k(xs)
    ok = ACCEPT[0] <= total <= ACCEPT[1]
    lines = [
        "# Uncertainty radius calibration (#341)",
        "",
        "Generated by `src/commuteer/buses/radius_eval.py`. Predicted radius = port of",
        "`busUncertaintyRadiusM` (app/src/lib/realWorld.ts) at the moment the next GPS fix",
        "arrives; actual error = distance from the previous fix to the new one.",
        "",
        f"- Source: {source}",
        f"- Fix pairs: {len(xs)}",
        f"- Overall 80% target coverage: **{_pct(total)}** "
        f"({'within' if ok else 'OUTSIDE'} the 75-85% acceptance band)",
        f"- Refit drift coefficient for 80% coverage: **{k:.2f}** (app uses {DRIFT_K})"
        f" -> coverage {_pct(coverage(xs, k))}",
        "",
        "## Coverage by route and period",
        "",
        "| Route | Period | Pairs | Median error (m) | Coverage | Refit coverage |",
        "|---|---|---:|---:|---:|---:|",
    ]
    order = {p: i for i, p in enumerate(PERIODS)}
    for (route, period), g in sorted(
        groups(xs).items(), key=lambda kv: (kv[0][0] == "other", kv[0][0], order[kv[0][1]])
    ):
        errs = sorted(s.error_m for s in g)
        med = errs[len(errs) // 2]
        lines.append(
            f"| {route} | {period} | {len(g)} | {med:.0f} | {_pct(coverage(g))} "
            f"| {_pct(coverage(g, k))} |"
        )
    lines += [
        "",
        "## Decision",
        "",
        (
            "Radius is calibrated; keep the constants."
            if ok
            else f"Refit `driftM` coefficient in `busUncertaintyRadiusM` from {DRIFT_K} "
            f"to {k:.2f} and re-run this report."
        ),
        "",
    ]
    return "\n".join(lines)


def run(data: Path, out: Path) -> str:
    xs = samples(history_tracks(data)) if data.exists() else []
    source = f"local bronze vehicle history under `{data.as_posix()}`"
    if len(xs) < MIN_PAIRS:
        xs = samples(fixture_tracks())
        source = "synthetic fixture (local history too small)"
    text = report(xs, source)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text, encoding="utf-8")
    return text


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(prog="radius_eval")
    ap.add_argument("--data", type=Path, default=Path("data"))
    ap.add_argument("--out", type=Path, default=Path("reports/radius_calibration.md"))
    args = ap.parse_args(argv)
    print(run(args.data, args.out))


if __name__ == "__main__":
    main()

"""ETA accuracy report (#342): fused (alpha-beta) vs TFI-only vs timetable.

Replays the silver `bus_examples` rows (one row = what was known `lead` minutes before
a bus reached a stop, plus the delay it really had there). Delay predictors, in minutes:

- timetable: 0 (the bus runs to timetable);
- tfi: TFI's live predicted delay;
- alpha-beta (#158): TFI's prediction as the prior, corrected towards the bus's own GPS
  delay (+ beta * trend) with a fixed gain per lead bucket; GPS innovations beyond
  3 sigma are rejected;
- kalman: same structure, but the gain comes from per-lead-bucket error variances.

Parameters (alpha, beta, variances, 80% bands) are fitted on a training half split by
trip id and scored on the other half. The report decides alpha-beta vs Kalman: Kalman
only replaces alpha-beta when it cuts MAE by at least 15%.

    PYTHONPATH=src python -m commuteer.buses.eta_eval --data data --out reports/eta_accuracy.md
"""

from __future__ import annotations

import argparse
import math
import random
import zlib
from collections import defaultdict
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path

from commuteer.buses.bands import quantile_sorted

LEADS = (5, 10, 20, 30, 45, 60)
KALMAN_GAIN_REQUIRED = 0.15
GATE_SIGMA = 3.0
MIN_ROWS = 500
ALPHAS = [round(0.05 * i, 2) for i in range(21)]
BETAS = [round(0.25 * i, 2) for i in range(5)]
METHODS = ("timetable", "tfi", "alpha_beta", "kalman")


@dataclass(frozen=True)
class Row:
    trip: str
    lead: int  # lead bucket, minutes
    tfi: float
    gps: float
    trend: float
    actual: float


def parse_rows(raw: Iterable[Mapping[str, str]]) -> list[Row]:
    out = []
    for r in raw:
        try:
            out.append(
                Row(
                    r["trip"],
                    int(float(r["lead_target_min"])),
                    float(r["tfi"]),
                    float(r["gps_delay"]),
                    float(r.get("gps_trend") or 0.0),
                    float(r["actual"]),
                )
            )
        except (KeyError, ValueError, TypeError):
            continue
    return [r for r in out if all(math.isfinite(v) for v in (r.tfi, r.gps, r.trend, r.actual))]


def split(rows: Sequence[Row]) -> tuple[list[Row], list[Row]]:
    """Deterministic 50/50 split by trip, so one trip never sits on both sides."""
    train: list[Row] = []
    test: list[Row] = []
    for r in rows:
        (train if zlib.crc32(r.trip.encode()) % 2 == 0 else test).append(r)
    return train, test


def _std(xs: Sequence[float]) -> float:
    if len(xs) < 2:
        return 1.0
    m = sum(xs) / len(xs)
    return max(0.05, math.sqrt(sum((x - m) ** 2 for x in xs) / (len(xs) - 1)))


@dataclass
class Model:
    """Prior = TFI's prediction; measurement = the bus's own GPS delay (+ beta * trend).

    x = tfi + k * (z - tfi), with k per lead bucket; z is gated out beyond 3 sigma.
    alpha-beta fits k directly (fixed gain schedule); Kalman derives k from variances.
    """

    beta: float = 0.0
    alpha: dict[int, float] = field(default_factory=dict)
    innov_sigma: dict[int, float] = field(default_factory=dict)
    gain: dict[int, float] = field(default_factory=dict)

    def measurement(self, r: Row) -> float:
        return r.gps + self.beta * r.trend

    def _update(self, r: Row, k: float) -> float:
        innov = self.measurement(r) - r.tfi
        if abs(innov) > GATE_SIGMA * self.innov_sigma.get(r.lead, 1e9):
            return r.tfi  # gated: GPS disagrees too much, keep the prior
        return r.tfi + k * innov

    def alpha_beta(self, r: Row) -> float:
        return self._update(r, self.alpha.get(r.lead, 0.0))

    def kalman(self, r: Row) -> float:
        return self._update(r, self.gain.get(r.lead, 0.0))


def predictors(m: Model) -> dict[str, Callable[[Row], float]]:
    return {
        "timetable": lambda r: 0.0,
        "tfi": lambda r: r.tfi,
        "alpha_beta": m.alpha_beta,
        "kalman": m.kalman,
    }


def mae(rows: Sequence[Row], f: Callable[[Row], float]) -> float:
    return sum(abs(r.actual - f(r)) for r in rows) / len(rows) if rows else float("nan")


def _by_lead(rows: Iterable[Row]) -> dict[int, list[Row]]:
    by: dict[int, list[Row]] = defaultdict(list)
    for r in rows:
        by[r.lead].append(r)
    return by


def fit(train: Sequence[Row]) -> Model:
    m = Model()
    by = _by_lead(train)
    best_total = math.inf
    for beta in BETAS:
        cand = Model(beta=beta)
        cand.innov_sigma = {
            k: _std([cand.measurement(r) - r.tfi for r in g]) for k, g in by.items()
        }
        total = 0.0
        for k, g in by.items():
            errs = []
            for a in ALPHAS:
                cand.alpha[k] = a
                errs.append((mae(g, cand.alpha_beta) * len(g), a))
            e, cand.alpha[k] = min(errs)
            total += e
        if total < best_total:
            best_total, m = total, cand
    for k, g in by.items():
        vp = _std([r.actual - r.tfi for r in g]) ** 2  # prior (TFI) error variance
        vm = _std([r.actual - m.measurement(r) for r in g]) ** 2  # GPS error variance
        m.gain[k] = vp / (vp + vm)
    return m


def bands(train: Sequence[Row], f: Callable[[Row], float]) -> dict[int, tuple[float, float]]:
    """10th/90th percentile of residuals per lead bucket: the 80% band."""
    by: dict[int, list[float]] = defaultdict(list)
    for r in train:
        by[r.lead].append(r.actual - f(r))
    out = {}
    for k, xs in by.items():
        s = sorted(xs)
        out[k] = (quantile_sorted(s, 0.1), quantile_sorted(s, 0.9))
    return out


def band_coverage(
    rows: Sequence[Row], f: Callable[[Row], float], b: Mapping[int, tuple[float, float]]
) -> float:
    xs = [r for r in rows if r.lead in b]
    if not xs:
        return float("nan")
    hit = sum(b[r.lead][0] <= r.actual - f(r) <= b[r.lead][1] for r in xs)
    return hit / len(xs)


@dataclass(frozen=True)
class Result:
    model: Model
    n_train: int
    n_test: int
    mae: dict[str, dict[int | str, float]]  # method -> lead (or "all") -> MAE
    cover: dict[str, dict[int | str, float]]
    counts: dict[int, int]

    @property
    def kalman_gain(self) -> float:
        ab, kf = self.mae["alpha_beta"]["all"], self.mae["kalman"]["all"]
        return (ab - kf) / ab if ab > 0 else 0.0

    @property
    def adopt_kalman(self) -> bool:
        return self.kalman_gain >= KALMAN_GAIN_REQUIRED

    @property
    def fused_beats_tfi(self) -> bool:
        return self.mae["alpha_beta"]["all"] < self.mae["tfi"]["all"]


def evaluate(rows: Sequence[Row]) -> Result:
    train, test = split(rows)
    m = fit(train)
    preds = predictors(m)
    by: dict[int, list[Row]] = defaultdict(list)
    for r in test:
        by[r.lead].append(r)
    maes: dict[str, dict[int | str, float]] = {}
    covers: dict[str, dict[int | str, float]] = {}
    for name, f in preds.items():
        b = bands(train, f)
        maes[name] = {"all": mae(test, f), **{k: mae(g, f) for k, g in by.items()}}
        covers[name] = {
            "all": band_coverage(test, f, b),
            **{k: band_coverage(g, f, b) for k, g in by.items()},
        }
    return Result(m, len(train), len(test), maes, covers, {k: len(g) for k, g in by.items()})


def fixture_rows(n_trips: int = 400, seed: int = 342) -> list[Row]:
    """Deterministic synthetic examples: true delay drifts; GPS lags, TFI is noisy."""
    rng = random.Random(seed)
    out = []
    for t in range(n_trips):
        base = rng.gauss(1.5, 2.0)
        trend = rng.gauss(0.0, 0.4)
        for lead in LEADS:
            actual = base + trend * lead / 10 + rng.gauss(0, 0.3 + lead / 40)
            gps = base + rng.gauss(0, 0.4)
            tfi = base + rng.gauss(0, 0.5 + lead / 30)
            if rng.random() < 0.03:
                tfi += rng.choice([-1, 1]) * 15  # feed glitch
            out.append(Row(f"fx{t}", lead, tfi, gps, trend, actual))
    return out


def history_rows(data: Path) -> list[Row]:
    from commuteer.buses.history import iter_silver, silver_window_keys
    from commuteer.collector.storage import LocalSink

    sink = LocalSink(data)
    keys = silver_window_keys(sink, "bus_examples")
    return [r for batch in iter_silver(sink, keys) for r in parse_rows(batch)]


def _f(x: float, pct: bool = False) -> str:
    if math.isnan(x):
        return "n/a"
    return f"{x * 100:.1f}%" if pct else f"{x:.2f}"


def report(res: Result, source: str) -> str:
    m = res.model
    leads = sorted(res.counts)
    lines = [
        "# ETA accuracy (#342)",
        "",
        "Generated by `src/commuteer/buses/eta_eval.py`. Delay error in minutes on a held-out",
        "half of trips (split by trip id); 80% bands = 10th-90th residual percentiles fitted",
        "on the training half per lead bucket.",
        "",
        f"- Source: {source}",
        f"- Rows: {res.n_train} train / {res.n_test} test",
        f"- alpha-beta: beta = {m.beta:.2f}, gate = {GATE_SIGMA:g} sigma, gain by lead: "
        + ", ".join(f"{k} min {m.alpha[k]:.2f}" for k in sorted(m.alpha)),
        "- Kalman gain by lead: " + ", ".join(f"{k} min {m.gain[k]:.2f}" for k in sorted(m.gain)),
        "",
        "## MAE (minutes) by lead bucket",
        "",
        "| Lead (min) | Rows | Timetable | TFI-only | Fused alpha-beta | Kalman |",
        "|---:|---:|---:|---:|---:|---:|",
    ]
    for k in leads:
        lines.append(
            f"| {k} | {res.counts[k]} | "
            + " | ".join(_f(res.mae[name][k]) for name in METHODS)
            + " |"
        )
    lines.append(
        f"| **all** | {res.n_test} | "
        + " | ".join(f"**{_f(res.mae[name]['all'])}**" for name in METHODS)
        + " |"
    )
    lines += [
        "",
        "## 80% band coverage by lead bucket",
        "",
        "| Lead (min) | Timetable | TFI-only | Fused alpha-beta | Kalman |",
        "|---:|---:|---:|---:|---:|",
    ]
    keys: list[int | str] = [*leads, "all"]
    for key in keys:
        label = "**all**" if key == "all" else str(key)
        lines.append(
            f"| {label} | " + " | ".join(_f(res.cover[n][key], True) for n in METHODS) + " |"
        )
    gain = res.kalman_gain
    tfi = res.mae["tfi"]["all"]
    ab = res.mae["alpha_beta"]["all"]
    lines += [
        "",
        "## Decision gate: alpha-beta vs Kalman",
        "",
        f"- Fused alpha-beta vs TFI-only MAE: {_f(ab)} vs {_f(tfi)} "
        f"({'fused better' if res.fused_beats_tfi else 'fused NOT better'}, "
        f"{_f((tfi - ab) / tfi * 100 if tfi else 0)}% change)",
        f"- Kalman MAE gain over alpha-beta: **{_f(gain * 100)}%** "
        f"(required: >= {KALMAN_GAIN_REQUIRED * 100:.0f}%)",
        f"- **Decision: {'adopt Kalman' if res.adopt_kalman else 'keep alpha-beta'}.**",
        "",
    ]
    return "\n".join(lines)


def run(data: Path, out: Path) -> Result:
    rows = history_rows(data) if data.exists() else []
    source = f"local silver `bus_examples` under `{data.as_posix()}`"
    if len(rows) < MIN_ROWS:
        rows = fixture_rows()
        source = "synthetic fixture (local history too small)"
    res = evaluate(rows)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(report(res, source), encoding="utf-8")
    return res


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(prog="eta_eval")
    ap.add_argument("--data", type=Path, default=Path("data"))
    ap.add_argument("--out", type=Path, default=Path("reports/eta_accuracy.md"))
    args = ap.parse_args(argv)
    run(args.data, args.out)
    print(args.out.read_text(encoding="utf-8"))


if __name__ == "__main__":
    main()

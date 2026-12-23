from __future__ import annotations

from datetime import date, timedelta

import pytest

pytest.importorskip("pandas")
pytest.importorskip("mlflow")  # the training module needs the `ml` extra (CI installs it)

import pandas as pd

from commuteer.buses.train import sample_trips, split


def _days(n: int, trips_per_day: int = 20, rows_per_trip: int = 5) -> pd.DataFrame:
    start = date(2026, 10, 28)
    return pd.DataFrame(
        [
            {"service_date": (start + timedelta(days=d)).isoformat(), "trip": f"{d}_{t}", "row": r}
            for d in range(n)
            for t in range(trips_per_day)
            for r in range(rows_per_trip)
        ]
    )


def test_split_by_date_uses_a_whole_calibration_week() -> None:
    train, calib, test, how = split(_days(56))
    assert train["service_date"].max() < calib["service_date"].min()
    assert calib["service_date"].max() < test["service_date"].min()
    assert calib["service_date"].nunique() == 7
    assert test["service_date"].nunique() == 14
    assert how.startswith("by date (56 days")


def test_short_history_keeps_the_older_split() -> None:
    _, calib, test, how = split(_days(10))
    assert calib["service_date"].nunique() == 1
    assert test["service_date"].nunique() == 2
    assert how.startswith("by date (10 days")


def test_sampling_keeps_whole_trips() -> None:
    df = _days(1, trips_per_day=400)
    sample = sample_trips(df, 500)
    assert 0 < len(sample) < len(df)
    assert (sample.groupby("trip").size() == 5).all()  # never part of a trip
    assert sample_trips(df, 10_000) is df

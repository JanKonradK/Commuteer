# Model card: Commuteer train arrival-delay model

Structure follows Mitchell et al., *Model Cards for Model Reporting* (2019) and the Hugging Face model card guidebook. All figures come from [`delay_model_results.md`](delay_model_results.md) and the training log of 2026-10-28.

## Model details

- **Name:** `pytorch_quantile_net` (Commuteer train delay model)
- **Type:** quantile regression network. Learned embeddings (dimension 8) for from-station, to-station, route, service type and weekday, joined with scaled numeric features, then a 3-layer GELU MLP (128 hidden units, dropout 0.1).
- **Target:** the *change* in delay between the current stop and a later stop, up to 12 stops ahead.
- **Output:** P50 plus two softplus gaps, so P10 ≤ P50 ≤ P90 always holds.
- **Loss:** pinball (quantile) loss.
- **Calibration:** conformalized quantile regression (Romano, Patterson & Candès, NeurIPS 2019) on a separate 7-day calibration window, targeting 80% coverage of the P10–P90 range.
- **Tracking:** MLflow (parameters, metrics, artefacts).
- **Deployment:** weights exported to JSON (450 KB); the forward pass is reimplemented in TypeScript and runs on the phone. A test checks it matches PyTorch on 25 held-out cases.
- **Trained:** 2026-10-28.

## Intended use

- **Primary use:** an arrival-window estimate for commuters on Irish Rail ("arrives around 10:05; 80% likely between 09:57 and 10:17").
- **Out of scope:** operational rail decisions, safety-related use, and any network other than Irish Rail. The model was not validated for disruption days or timetable changes after October 2026.

## Factors

- **Service type:** DART (E), Commuter (P, D), InterCity (A). Performance differs sharply between them (see below).
- **Horizon:** number of stops ahead (1–12). Error grows with distance.
- **Time:** time of day and weekday are inputs; seasonal effects are not covered by 8 weeks of data.

## Metrics

- **MAE** of the P50 prediction, in minutes.
- **Pinball loss** averaged over P10, P50 and P90.
- **Coverage** of the calibrated P10–P90 range (target 80%).
- **Range width** in minutes (narrower is better at equal coverage).

## Training and evaluation data

- **Source:** Irish Rail realtime API (public, no key): scheduled and actual times at every stop, collected by the AWS pipeline and a backfill.
- **Period:** 56 service days, 2026-09-02 to 2026-10-27; 41,847 train-days and 523,399 stop records.
- **Split by date** (no leakage from the future): training on the oldest weeks (2,000,000 examples), calibration on the next 7 days (426,938), test on the most recent 14 days (735,463).

## Quantitative analysis (test set)

| Model | MAE (min) | Pinball loss | Coverage | Range width (min) |
|---|---|---|---|---|
| Timetable (no delay) | 4.02 | 1.479 | 71.6% | 9.40 |
| Persistence | 1.85 | 0.654 | 78.6% | 4.80 |
| Historical | 1.48 | 0.514 | 78.4% | 3.76 |
| Gradient boosting (scikit-learn) | 1.35 | 0.467 | 78.2% | 3.44 |
| **PyTorch quantile network** | **1.35** | **0.461** | 77.9% | **3.38** |

The network ties gradient boosting on MAE and wins on pinball loss and range width.

| Service type | Test examples | MAE (min) | Coverage |
|---|---|---|---|
| DART (E) | 496,124 | 1.05 | 78% |
| Commuter (P) | 96,751 | 1.38 | 78% |
| Commuter (D) | 93,504 | 1.28 | 79% |
| InterCity (A) | 49,024 | 4.45 | 70% |

By horizon: 0.57 min MAE one stop ahead, 1.45 min at five, 2.01 min at twelve.

## Limitations

- **InterCity under-performs:** 4.45 min MAE and about 70% coverage instead of 80%. Longer journeys, more variable delays and fewer examples. DART makes up two-thirds of the test set, so the headline numbers lean on it.
- **Coverage drift:** 77.9% overall versus an 80% target. Conformal guarantees assume the test weeks are exchangeable with the calibration week; delays drift week to week, so coverage decays without recalibration.
- **Short history:** 8 weeks; no winter, holiday or major-disruption periods.
- **Horizon:** error roughly triples from one stop ahead to twelve.

## Ethical considerations

Public operational data only; no personal data is collected or modelled. Private timetables (for example an employer shuttle) are kept in a git-ignored folder and never published.

## Caveats and recommendations

- Calibrate per service type (Mondrian conformal) so InterCity ranges reach 80%.
- Recalibrate weekly from the live collector, with drift checks before shipping a new model.
- Treat ranges as estimates for planning, not guarantees.

# Bus delay model results

Task: predict a bus's delay at a stop it hasn't reached yet, 5-60 minutes ahead.
Actual delays come from GPS positions (when the bus really passed the stop), not
from TFI's estimates. All models' ranges are calibrated to cover ~80%.

Data: by date (53 days, 2026-10-28 to 2026-12-19; calibration = 7 days from 2026-11-29; test = last 14 days from 2026-12-06); 9,540,925 / 2,108,775 / 4,229,654 examples (train / calibration / test), 89,039 trips, 370 routes.

| Model | Error of middle estimate (min) | Pinball loss | Coverage | Range width (min) |
|---|---|---|---|---|
| tfi_live_estimate | 3.32 | 1.225 | 80.1% | 9.58 |
| timetable | 6.22 | 2.237 | 79.7% | 19.14 |
| gps_delay_carried_forward | 4.67 | 1.833 | 80.1% | 11.75 |
| gradient_boosting | 2.80 | 0.928 | 79.9% | 8.23 |
| pytorch_quantile_net | 2.68 | 0.883 | 79.6% | 7.83 |

## Error (min) by how far ahead, and on route 466

| model                     |   5 min |   10 min |   20 min |   30 min |   45 min |   60 min |   route 466 |
|:--------------------------|--------:|---------:|---------:|---------:|---------:|---------:|------------:|
| tfi_live_estimate         |    1.85 |     2.33 |     3.13 |     3.98 |     4.89 |     5.70 |        3.52 |
| timetable                 |    5.81 |     5.80 |     6.06 |     6.39 |     6.80 |     7.21 |        4.82 |
| gps_delay_carried_forward |    2.23 |     3.14 |     4.25 |     5.56 |     7.27 |     9.24 |        8.33 |
| gradient_boosting         |    1.48 |     2.02 |     2.69 |     3.38 |     4.11 |     4.74 |        3.04 |
| pytorch_quantile_net      |    1.29 |     1.94 |     2.61 |     3.29 |     4.00 |     4.58 |        2.80 |

## Stops in the app's region only (app\src\data\bus-pack.json)

Same models and calibration, scored only on stops the app covers.

| model                     |   examples |   mae_min |   pinball |   coverage |   width_min |
|:--------------------------|-----------:|----------:|----------:|-----------:|------------:|
| tfi_live_estimate         |      18656 |     4.265 |     1.684 |      0.779 |       9.576 |
| timetable                 |      18656 |     7.475 |     2.695 |      0.750 |      19.140 |
| gps_delay_carried_forward |      18656 |     6.701 |     2.787 |      0.742 |      11.748 |
| gradient_boosting         |      18656 |     2.933 |     0.992 |      0.776 |       7.660 |
| pytorch_quantile_net      |      18656 |     2.830 |     0.952 |      0.787 |       7.140 |

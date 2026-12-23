<p align="center">
  <img src="app/src/assets/logo-lockup.svg" alt="Commuteer" height="64" />
</p>

Public transport planning that works from how reliable each train *actually* is, not just the timetable. It's built for commuters in Ireland, starting with the Midlands.

Instead of "arrives 09:58", Commuteer says **"arrives around 10:05; 80% likely between 09:57 and 10:17"**. That range comes from a model trained on 8 weeks of real Irish Rail journeys, and it runs on the phone.

> **Results at a glance** (held-out test: the most recent 14 days, split by date)
> average arrival error **1.35 min** (timetable 4.02) · pinball loss **0.461** (gradient boosting 0.467) · 80% range covers **77.9%** · trained on **41,847 train-days**, 523,399 stop records.
> Known weak spot: InterCity trains (4.45 min, 70% coverage). Details in the [model card](reports/model-card.md).

```mermaid
flowchart LR
    EB[EventBridge Scheduler] --> L[Lambda collectors]
    L --> S3[(S3 raw history)]
    S3 --> F[Feature build<br/>split by date]
    F --> NN[PyTorch quantile MLP<br/>P10 / P50 / P90]
    NN --> CQR[Conformal calibration<br/>80% target]
    CQR --> TS[On-device TypeScript<br/>forward pass in the app]
    NN -. tracked .-> ML[MLflow]

    style EB fill:#121219,stroke:#38D6F5,color:#F4F4F6
    style L fill:#121219,stroke:#38D6F5,color:#F4F4F6
    style S3 fill:#121219,stroke:#8FA2FF,color:#F4F4F6
    style F fill:#121219,stroke:#8FA2FF,color:#F4F4F6
    style NN fill:#15121F,stroke:#C77DFF,color:#F4F4F6
    style CQR fill:#15121F,stroke:#C77DFF,color:#F4F4F6
    style TS fill:#121219,stroke:#46C795,color:#F4F4F6
    style ML fill:#121219,stroke:#B8C4D6,color:#F4F4F6
```

| Benchmark (test set) | Average error (min) | Pinball loss | 80% range covers |
|---|---|---|---|
| Timetable | 4.02 | 1.479 | 71.6% |
| Gradient boosting (scikit-learn) | 1.35 | 0.467 | 78.2% |
| **PyTorch quantile network** | **1.35** | **0.461** | 77.9% |

Three parts:

| Part | What it does | Stack |
|---|---|---|
| [Data collector](#1-data-collector-aws) | Records live train and bus feeds 24/7 to build a delay history | Python, AWS Lambda, EventBridge Scheduler, S3, Terraform |
| [Delay models](#2-delay-models) | Predict a train's arrival-delay range from where it is now | PyTorch, scikit-learn, MLflow, conformal prediction |
| [Android app](#3-android-app) | Trains with predicted arrival ranges, live buses, your own shuttle timetables, and two-leg commutes | TypeScript, React, Capacitor; model runs on-device |

## 1. Data collector (AWS)

No public source keeps a record of how late Irish trains and buses actually run, so Commuteer builds that history itself.

| Feed | Source | How often | What it gives |
|---|---|---|---|
| Train positions | Irish Rail realtime API (no key) | every 30 s | every running train, where it is, how late |
| Train movements | Irish Rail realtime API | nightly | scheduled **and actual** times at every stop: exact delay data |
| Bus trip updates | Transport for Ireland GTFS-Realtime (free key) | every 60 s | predicted delays for Bus Éireann and other operators |
| Vehicle positions | Transport for Ireland GTFS-Realtime | every 60 s | where every bus is |
| Timetable | Transport for Ireland GTFS (national) | daily, kept when it changes | the schedule each delay is measured against |

```
EventBridge Scheduler (Europe/Dublin)
  ├─ every minute ─► Lambda: poller ──────────┐
  ├─ 02:30 nightly ─► Lambda: rail_movements ─┼─► S3  bronze/<source>/date=YYYY-MM-DD/...
  ├─ 05:00 daily ──► Lambda: gtfs_snapshot ───┘       (raw, gzipped, partitioned by date)
  ├─ 05:30 daily ──► Lambda: app_timetable ──► S3  gold/    (the app's bus and train timetables)
  ├─ 06:00 nightly ─► Lambda: bus_history ────► S3  silver/  (actual bus times, scored predictions)
  └─ 07:00 nightly ─► Lambda: app_data ───────► S3  gold/    (arrival ranges, segment times)

SSM Parameter Store ─► API key (never in code, git or Terraform state)
CloudWatch ─► alarms (collector silent, feed failing, nightly job failed) ─► SNS email
AWS Budgets ─► email at 80% of the monthly budget
```

- **Standard library only:** the Lambda code has no dependencies, so the package is a few KB.
- **ARM (Graviton) Lambdas:** about 20% cheaper than x86.
- **Raw responses kept as-is:** parsing can be improved later and re-run over the full history.
- **Cost:** about $1–3 a month.
- **Deployed with Terraform:** 28 resources in eu-north-1.

**Backfill.** Irish Rail also serves past days' stop-by-stop times, so `commuteer-collect backfill` builds a history immediately instead of waiting months. It uses train codes from the national timetable. For 8 weeks it requested 45,642 runs and stored **41,206 new runs** (878 were already collected live, 4,436 were not running) with **0 failed requests**. After joining with the timetable, the training dataset holds **41,847 train-days**.

## 2. Delay models

**Task:** a train has just left a stop. Predict the range of its arrival delay (10th, 50th and 90th percentile) at each of the next 12 stops.

**Data:** 56 days (2 Sep – 27 Oct 2026), 41,847 train-days and 523,399 stop records. That gives 2.0M training examples, 0.43M for calibration and 0.74M for testing. **The split is by date:** models train on older weeks and are tested on the most recent 14 days, so the test data comes strictly after the training data, as it would in real use.

**Features:** current delay and whether it's growing or shrinking, scheduled minutes remaining, stops in between, time of day (cyclical), weekday, the two stations, the route and the service type.

**Models**, each tracked in MLflow:

| Model | What it is | Average error (min) | Pinball loss | 80% range covers | Range width (min) |
|---|---|---|---|---|---|
| Timetable | assumes no delay | 4.02 | 1.479 | 71.6% | 9.40 |
| Persistence | current delay stays the same | 1.85 | 0.654 | 78.6% | 4.80 |
| Historical | past delay changes for the same route and stops | 1.48 | 0.514 | 78.4% | 3.76 |
| Gradient boosting | scikit-learn, one model per percentile | 1.35 | 0.467 | 78.2% | 3.44 |
| **PyTorch network** | embeddings + MLP, quantile loss | **1.35** | **0.461** | 77.9% | **3.38** |

**The PyTorch network:**
- **Inputs:** learned embeddings for stations, routes, service types and weekdays, joined with the scaled numeric features.
- **Body:** a 3-layer GELU MLP, trained with pinball loss on the *change* in delay.
- **Output:** the median plus two positive gaps (via softplus), so the 10th ≤ 50th ≤ 90th percentile always holds.

**Calibration.** Conformalized quantile regression (Romano et al., 2019) adjusts each model's range on a held-out week so that it targets 80% coverage.

**Limits, stated plainly:**
- **Mostly DART data.** DART is two-thirds of the test set, and the model does best there (1.05 min error). For **InterCity trains (code A) the error is 4.45 min, and ranges cover 70%, not 80%**: longer journeys, more variable delays and fewer examples. Calibrating separately per service type ("Mondrian" conformal) is the next step.
- **Coverage slightly under target (77.9%).** Conformal guarantees assume the test weeks behave like the calibration week, and delays drift over time. Recalibrating weekly on the live collector's data would fix this.
- **Accuracy drops with distance.** Error grows from 0.57 min one stop ahead to 2.01 min twelve stops ahead.

Full breakdown: [`reports/delay_model_results.md`](reports/delay_model_results.md). Model card (intended use, data, limitations): [`reports/model-card.md`](reports/model-card.md).

## 3. Android app

Pick your commute (for example Athlone → Dublin Heuston). Each train shows **departure → predicted arrival**, with timetable times struck through when they've changed, and a bar that draws the arrival window:

- **band:** where the train is 80% likely to arrive;
- **dot:** the best guess;
- **white tick:** the timetable;
- **colour:** green = very likely within 5 min of the timetable, amber = uncertain, red = probably late.

- **No server:** the app calls Irish Rail directly through Android's native networking (Capacitor HTTP).
- **On-device model:** the trained PyTorch network is exported to JSON (450 KB) and its forward pass is reimplemented in TypeScript. A test checks it reproduces PyTorch's outputs on 25 held-out cases.
- **Reliable:** requests time out and retry; the last results stay on screen with a warning when there's no signal; the station list is cached; it refreshes every minute while open.
- **Tested:** Vitest tests cover parsing, the midnight crossover, the model's match with PyTorch, and journey logic. It has also been run on an Android emulator, both online and offline.

### Buses, shuttles and commutes

- **🚌 Buses.** `commuteer-buses pack` cuts the 200 MB national timetable down to the Midlands: every bus calling within 40 km of Athlone, with all its stops (61 routes, 7,788 trips), with each trip's running days resolved over 120 days. A second file holds every Irish Rail train (152 stations, 3,936 trains). About 450 KB gzipped with the road shapes, bundled in the app so it works offline and refreshed daily. **All routes** and **All lines** list everything, stop by stop.
- **Live bus delays.** A Lambda function URL (`bus_live`) returns delays for the trips a phone asks about. It reads the snapshot the collector already saved, so phones never see the Transport for Ireland key and TFI gets no extra traffic. It decodes the GTFS-Realtime protobuf with a small standard-library decoder, which is tested against Google's official bindings on 3,565 real trips. Responses take about 160 ms.
- **🚐 Your own timetables.** Paste times as plain text (`07:45 Inny Kayak Club`, with `*` for drop-off only); they're stored on the phone. Private timetables, like an employer's staff shuttle, go in `app/src/local/*.shuttles.json`. That folder is git-ignored and built into your own APK only.
- **⭐ Commutes.** Two legs with a walk between them (e.g. bus 466 Athlone → Ballymahon, walk, shuttle → work). Each option shows **Leave / Arrive** with a countdown, plain-language chips ("2 min to spare", "On time", "Timetable only"), and a step-by-step timeline: time, place, and what you do next. The next trip opens by default; later ones expand on tap. Live bus delays feed the connection. When several first legs reach the same second leg, only the latest is shown (least waiting), and shuttle runs end at shift changes. ⇄ reverses it for the trip home.
- **Bus delay model (in progress).** See below.

## 4. Bus delay model

TFI's live bus estimates are decent near the start of a route but drift further out. A bus model needs **actual** times, which no feed publishes, so Commuteer reconstructs them:

- **Actual stop times from GPS** (`commuteer.buses.history`). Every Bus Éireann vehicle reports its position each minute. For each trip, each stop is projected onto the path between consecutive GPS fixes, in route order, and the passage time is interpolated at the closest approach. Stops the bus never came within 300 m of stay unknown. One morning (85 minutes) gave **59,656 actual stop times across 2,797 trips**. The vehicle decoder is tested against Google's bindings, and stop matching on synthetic and out-and-back routes.
- **Scoring TFI** (same test weeks). Average error is 1.9 min five minutes ahead and 5.7 min an hour ahead. It beats the timetable at every distance.
- **Model.** The train model's classes (PyTorch quantile network, gradient boosting, conformal calibration, MLflow), now configurable by feature set, predict the **correction to TFI's estimate**. Inputs: TFI's estimate, the GPS-measured delay and its trend, timetabled minutes to the stop, time since the last stop, stops ahead, time of day, weekday, route and stop. A test guards against a leak caught during development: "minutes until arrival" uses the actual arrival, so only the *timetabled* minutes are allowed as an input. A second leak was found in December: examples were *chosen* by the actual time to arrival, which inflated earlier scores. They are now sampled by the clock. [`reports/eta_accuracy.md`](reports/eta_accuracy.md) predates that fix.
- **Result (53 days, tested on 6–19 December 2026, never seen in training).** Average error: TFI 3.32 min → gradient boosting 2.80 → PyTorch network **2.68 min (−19%)**. At stops in the app's region: 4.26 → **2.83 min (−34%)**, on 18,656 examples. Route 466: 3.52 → 2.80. Ranges cover 79.6% and are narrower than TFI's (7.8 vs 9.6 min). Full table: [`reports/bus_model_results.md`](reports/bus_model_results.md).
- **What's next.** The model beats TFI on unseen days, so it can go into the app. It is not there yet. A nightly Lambda (`bus_history`, 06:00) adds each day's history to S3 (`silver/`).
- **Rides to the second.** The app's trip recorder (Settings → Trip recorder, off by default) saves the phone's position every second while travelling, on the phone only. `commuteer-buses rides` matches each shared trip to the bus whose reported positions stayed next to the phone, and writes when it passed each stop. Tested by replaying 76 real buses from the feed as if a phone were on board, with and without an 8 s lag: the right trip was found in 151 of 152 cases.

## Development

Requires [uv](https://docs.astral.sh/uv/) and Node.js.

```sh
# Collector + models (Python)
uv sync --extra ml
uv run pytest                                    # 144 tests (AWS mocked with moto)
uv run ruff check . && uv run mypy src tests     # lint + strict types

uv run commuteer-collect poll --loop             # collect live feeds into ./data
uv run commuteer-collect backfill --days 56 --gtfs data/gtfs/GTFS_All.zip
uv run commuteer-train                           # train, compare, log to MLflow, export app model
uv run commuteer-buses pack --gtfs data/gtfs/GTFS_All.zip   # Midlands bus timetable for the app
uv run commuteer-buses history --date 2026-10-28 --gtfs data/gtfs/GTFS_All.zip   # actual bus times
uv run commuteer-buses rides --trips commuteer-trips.zip --bucket <data_bucket>  # recorded trips -> bus stop times
uv run commuteer-buses train                     # bus models vs TFI's live estimate
uv run mlflow ui --backend-store-uri sqlite:///mlflow.db

# Android app
cd app
npm install
npm test                                         # 607 tests (Vitest)
npm run dev                                      # browser preview at localhost:5173
npm run build:android                            # signed APK + SHA256SUMS.txt (needs JDK 21, Android SDK)
```

## Releases and in-app updates

The app updates itself from GitHub Releases, the same way as [Memoria](https://github.com/JanKonradK/Memoria):

1. Bump `version` in `app/package.json` and write notes in `docs/releases/v<version>.md`.
2. Push a tag `v<version>`. The **Release** workflow tests the app, refuses a tag that doesn't match `package.json`, builds the APK signed with the key from the `ANDROID_KEYSTORE_BASE64` secret, and publishes it with `SHA256SUMS.txt`.
3. Installed apps check GitHub on launch and twice a day and show a banner. **Install** downloads the APK, verifies its SHA-256 against the release, and opens Android's installer (`AppUpdaterPlugin.java`).

Android only accepts an update signed with the same key as the installed app, and with a higher version code (from `package.json`: 0.2.0 → 200). Saved trips and timetables live in the app's storage and are kept across updates. Personal presets from `app/src/local/` are saved to that storage on first launch, so updates built on GitHub, which don't include them, keep them.

## Deploy the collector (AWS, eu-north-1)

Requires Terraform ≥ 1.10 and the AWS CLI, signed in.

```sh
cd infra/terraform
cp terraform.tfvars.example terraform.tfvars    # set alert_email
terraform init && terraform apply

# Add the Transport for Ireland key (https://developer.nationaltransport.ie):
aws ssm put-parameter --name /commuteer/nta_api_key --type SecureString --overwrite --value <key>
```

## Documentation

- [Architecture](docs/architecture.md) — RAPTOR planner, α-β ETA fusion, versioned data bundle, live data provider, Android FGS ride mode, feature flags, brand pipeline, and licences.
- [Design system](docs/design.md) — surfaces, colour roles, type, controls, motion and map labels.
- [Operations & privacy](docs/ops.md) — AWS cost table (`eu-north-1`), spend-limit runbook, weekly pack refresh, map tile terms, and privacy guarantees.
- [Performance & battery](docs/perf.md) — 60 fps map verification protocol and Android Doze/ride battery budgets.
- [Brand specification](docs/brand/commuteer-brand.md) — "The Loop" construction grid, palette tokens, and icon asset matrix.
- [Changelog](CHANGELOG.md) — v0.6.0 summary and links to prior releases.

## Roadmap

- **Per-service-type calibration**, so InterCity ranges hit 80% coverage.
- **Weekly retraining** from the live collector's data, with drift checks.
- **Transfers:** the chance of making a connection, and "get off early and switch" suggestions.
- **Bus delay model** once the collector has a few weeks of bus history; then "chance you make the shuttle" instead of minutes to spare.
- **Nightly timetable refresh** for the bus pack, built by the existing `gtfs_snapshot` Lambda.

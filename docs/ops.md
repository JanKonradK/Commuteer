# Operations: cost guard and runbooks

Everything runs in one AWS **project**, in its **selected Region**, `eu-north-1`
(Stockholm). Nothing may be created in another Region (the only exceptions AWS allows are
WAF and CloudWatch Logs in `us-east-1` for global resources, which this project does not
use).

**Confirm the selected Region:** AWS Settings (<https://settings.aws.com/>) → View all
projects → Overview → Additional Info → Region. If you can't see it there, check
`region` in `~/.aws/config`. It must match `aws_region` in `infra/terraform/variables.tf`.

## Expected monthly cost

Approximate list prices (Lambda arm64 ≈ $0.0000133/GB-s + $0.20 per million requests;
S3 Standard ≈ $0.005 per 1,000 PUTs, $0.0004 per 1,000 GETs, $0.023/GB-month;
CloudWatch Logs ≈ $0.50/GB ingested). Check real numbers in the AWS Billing and Cost
Management console → Cost Explorer, filtered to the `Project = commuteer` tag.

| Item | Volume / month | List price | After always-free allowances* |
| --- | --- | --- | --- |
| Poller Lambda (every minute, 256 MB, ~60 s window) | 43,800 invocations, ~657k GB-s | ~$8.80 | ~$3.40 (first 400k GB-s free) |
| Poller S3 PUTs (trains every 30 s, 2 bus feeds every 60 s, only when changed, bronze + latest) | up to ~350k PUTs | up to ~$1.75 | same |
| Nightly jobs (`bus_history` and `app_data` 3 GB, `app_timetable` 3 GB, `rail_movements`, `gtfs_snapshot`) | ~150 runs, ~120k GB-s | ~$1.60 | ~$0 |
| `bus_live` public API (512 MB, ~0.3 s) | per 100k calls: ~15k GB-s + 2 S3 GETs each | ~$0.30 per 100k calls | ~$0.10 per 100k calls |
| App data bundle (`gold/app-data`): nightly bands/segments, daily pack/shapes/rail, manifest | < 300 PUTs, GETs via `bus_live` | < $0.01 | < $0.01 |
| S3 storage (raw snapshots grow over time) | a few GB | ~$0.05–0.25 | same |
| CloudWatch Logs (30-day retention, `log_retention_days`) | < 0.2 GB | < $0.10 | ~$0 (5 GB free) |
| CloudWatch alarms | 11 standard alarms | $1.10 | $0.10 (10 free) |
| AWS Budgets (2 cost budgets), SNS email, SSM standard parameter | — | $0 | $0 |

\* AWS "always free" Lambda/CloudWatch allowances, if the project's plan includes them —
check with `aws freetier get-account-plan-state` (below).

**Target: ~$1–3/month. Flag:** at these estimates the **poller is the dominant cost and
alone can push the total to ~$5–6/month** (≈ $12–13 at list price). Cheapest levers, in
order:

1. Lower poller memory from 256 MB to 128 MB (`local.functions.poller.memory` in
   `infra/terraform/collector.tf`). The poller is network-bound; this halves its GB-s
   (~330k, inside the 400k free allowance). Watch `Duration` after the change.
2. Poll Irish Rail every 60 s instead of 30 s. The bus feeds are already at TFI's limit of one
   call per key every 60 s; faster polling is refused (HTTP 429).
3. Keep `bus_live_reserved_concurrency` and the `bus-live-invocations` alarm in place so
   API abuse cannot grow the `bus_live` line unnoticed.

The `commuteer-monthly` budget ($10, `monthly_budget_usd`) mails at 80% actual and 100%
forecast. The optional `commuteer-expected-monthly` budget (`enable_budget_alarm = true`,
`expected_monthly_cost_usd = 3`) mails at 80% (= $2.40) actual or forecast; enable it
once the plan check below confirms Budgets is supported, and raise
`expected_monthly_cost_usd` if you accept the poller cost above.

## Checks before changing infrastructure

### Plan state

```sh
aws freetier get-account-plan-state
```

- `"accountPlanType": "FREE"` → only services on the
  [Free plan list](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html#supported-services-free-tier)
  work. Confirm AWS Budgets is there before setting `enable_budget_alarm = true`.
- `"accountPlanType": "PAID"` → see the
  [Paid plan list](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html#supported-services-paid-plan).
- Not on either list → the service needs advanced features activated for the project
  ([not supported list](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html#unsupported-services)).

### Lambda concurrency (before setting `bus_live_reserved_concurrency`)

```sh
aws lambda get-account-settings --region eu-north-1
```

AWS always keeps 100 concurrent executions unreserved. Only set
`bus_live_reserved_concurrency = 10` if

```
AccountLimit.ConcurrentExecutions − (concurrency already reserved by other functions) − 10 ≥ 100
```

i.e. the limit is at least 110 with nothing else reserved. New projects often start with a
limit of 10: leave the variable `null` (no reservation) and rely on the
`commuteer-bus-live-invocations` (> 2,000 calls / 5 min) and
`commuteer-bus-live-throttles` (over 20 per 15 min for an hour) alarms. Throttled requests get HTTP 429, so the app
shows timetable times without live data until the load drops.

## Spend-limit pause runbook

On the paid plan a project can have a **spend limit**; exceeding it **pauses the project**.
Symptoms: everything that worked starts failing at once with `AccessDenied` (Lambda
invocations, S3 reads in `bus_live`, the GitHub pack workflow), the `poller-silent`
alarm fires, the app shows "offline" live data.

1. **Check spend status:** AWS Settings → Billing. Confirm whether the project is paused
   for its spend limit and what the current month's spend is.
2. **Only a project owner can change the spend limit.** A team member who sees the pause
   must ask the owner; do not create IAM users or roles to work around it.
3. Find the cause before raising the limit: Cost Explorer by service, then the
   `bus-live-invocations` / `bus-live-throttles` alarms and `bus_live` `Invocations`
   metric (API abuse), then the poller's `Duration` (cost table above).
4. If `bus_live` traffic is the cause, set `bus_live_reserved_concurrency` (after the
   concurrency check above). In an emergency, `aws lambda put-function-concurrency
   --function-name commuteer-bus_live --reserved-concurrent-executions 0 --region eu-north-1`
   switches the public API off (undo with `delete-function-concurrency`; Terraform will
   also reset it on the next apply). The app keeps working from the bundled timetable.
5. Once the limit is raised or the month rolls over, check the poller resumed
   (`poller-silent` alarm returns to OK) and that `gold/app-data/manifest.json` was
   refreshed by the next nightly `app_data` run.

Data collected while the project was paused is lost (the poller cannot backfill realtime
feeds); note the gap so model training can exclude those days.

## Timetable refresh

The `app_timetable` Lambda (05:30 Irish time) rebuilds the bus pack, route shapes and train
timetable from the latest GTFS snapshot and publishes them. This has to be daily: TFI renumbers
trips every few days and live times are looked up by trip ID, so an old pack quietly loses its
live buses. If it fails, the app keeps the last published timetable.

### By hand (`.github/workflows/pack.yml`)

One-time setup:

1. `terraform apply -var 'github_repository=<owner>/<repo>'` (add
   `-var 'github_oidc_provider_arn=<arn>'` if the project already has a
   `token.actions.githubusercontent.com` OIDC provider). This creates only IAM resources:
   a role that may `s3:PutObject`/`s3:GetObject` on `gold/app-data/*` and nothing else.
2. In GitHub → Settings → Environments, create `production-data` with required reviewers,
   and the environment variables `AWS_PACK_ROLE_ARN` (`terraform output
   github_pack_role_arn`) and `DATA_BUCKET` (`terraform output data_bucket`).
3. Settings → Actions → General: allow GitHub Actions to create pull requests (used only
   when the bundled pack has < 45 days left).

Each run builds the pack, shapes and train timetable from TFI GTFS static, checks the part sizes (< 4 MB
gzipped each, shapes ≤ 420 KB raw; shapes are coarsened from 6 m up to 40 m tolerance to
fit), waits for approval, then publishes `gold/app-data/pack/<version>.json`,
`gold/app-data/shapes/<version>.json` and merges them into `gold/app-data/manifest.json`
(other entries, e.g. the nightly bands, are kept). Manual runs default to a dry run.

### After a dry run

A dry run writes `gold/app-data/staging/pack/…`, `…/staging/shapes/…` and
`…/staging/manifest.json`. The workflow role cannot delete objects, so **after every dry
run, decide whether to keep or delete the staging objects** (they cost almost nothing,
but clutter the bucket):

```sh
aws s3 ls  s3://<data_bucket>/gold/app-data/staging/ --recursive --region eu-north-1
aws s3 rm  s3://<data_bucket>/gold/app-data/staging/ --recursive --region eu-north-1   # only if deleting
```

## Map tiles

The map uses OpenFreeMap's vector tiles (free, no key), with OpenStreetMap's tile servers as the fallback, both fetched by the phone (nothing on the AWS bill).
Their [usage policy](https://operations.osmfoundation.org/policies/tiles/) allows light use with
visible attribution and no bulk downloading. For many users, move to a paid or self-hosted
tile source first. CARTO's dark tiles were dropped in December 2026, when they began to require a key.

## Privacy (#340)

What leaves the phone, and what does not:

- **Sent to Commuteer's own API** (`bus_live`): a map bounding box (`?bbox=`, the visible
  area) or trip ids (`?trips=`, the buses you follow). No account or device id.
- **Sent to third parties, by the phone directly.** Each sees the phone's IP address and:
  - the router (`routing.openstreetmap.de`): the exact start and end of each walk in
    the journey you select, which can be your current position or a saved place, and the stops of
    a ride whose road is not in the timetable data;
  - Open-Meteo (`api.open-meteo.com`): the coordinates the forecast is for;
  - Nominatim (`nominatim.openstreetmap.org`): the text you type in the place search;
  - OpenFreeMap (or OpenStreetMap tile servers as the fallback): the map tiles you look at.
- **Never sent:** ride history, personal stats, shuttle timetables and the saved-places list
  as such.
- **Ride mode** (`LiveJourneyService`, flag `rideFgsLocation`) reads location only on the
  phone, only while a ride runs, through a foreground service started while the app is
  visible (`specialUse|location`, no background-location permission). Positions are used
  for "your stop" proximity and are not stored or sent.
- **Trip recorder** (`TripRecorderService`, off until switched on in Settings): saves a position
  every second while the phone moves at vehicle speed, car trips included, plus up to 15
  minutes of walking and waiting before it, to app-private files. It asks for background
  location so it can come back after a restart. Nothing is uploaded: files leave the phone
  only through **Share trips**, and stay until **Delete trips**. Treat a shared zip as
  sensitive, since it shows where you live and work.
- **No cloud backup of personal data.** Saved places, `place-locations`, ride history and
  personal stats live in WebView localStorage / IndexedDB. `AndroidManifest.xml` sets
  `android:allowBackup="false"` and `android:dataExtractionRules="@xml/data_extraction_rules"`;
  `res/xml/data_extraction_rules.xml` excludes `app_webview/`, databases, shared prefs and
  files from both cloud backup and device-to-device transfer (Android 12+). App updates keep
  this data; uninstalling removes it.

Check after changing the manifest:

```sh
adb shell bmgr backupnow com.jankonradk.commuteer   # expect: package not eligible / nothing backed up
adb backup -f c.ab com.jankonradk.commuteer          # expect: an empty archive (no app_webview/)
```

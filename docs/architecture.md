# Commuteer Architecture

Covers master-plan item **#344** and documents the agreed trade-offs across the collector, ML pipeline, client app, and Android native layer.

```mermaid
flowchart LR
  subgraph AWS["AWS (eu-north-1)"]
    EB[EventBridge Scheduler] --> Poller[Lambda: poller<br/>trains 30 s, buses 60 s]
    EB --> Hist[Lambda: bus_history<br/>nightly 06:00]
    EB --> Timetable[Lambda: app_timetable<br/>daily 05:30]
    EB --> AppData[Lambda: app_data<br/>nightly 07:00]
    Poller --> S3[(S3 bronze / silver / gold)]
    Hist --> S3
    AppData --> S3
    Timetable --> S3
    S3 --> Live[Lambda Function URL: bus_live<br/>live + ?data=manifest]
  end
  subgraph Client["App (React + Capacitor Android)"]
    Bundle[dataBundle.ts<br/>IndexedDB + bundled fallback]
    LD[liveData.ts<br/>single poller]
    Map[MapView + Canvas + frameLoop]
    Copilot[onBoard + rideStore<br/>α-β ETA fusion]
    Plan[plannerClient → RAPTOR<br/>main thread]
    FGS[LiveJourneyService.java<br/>FGS specialUse|location]
  end
  Live -->|ETag / 304| LD
  Live -->|gzip parts < 4 MB| Bundle
  Bundle --> Plan
  Bundle --> Map
  LD --> Map
  LD --> Copilot
  Copilot <--> FGS

  style AWS fill:#121219,stroke:#38D6F5,color:#F4F4F6
  style Client fill:#121219,stroke:#8FA2FF,color:#F4F4F6
  style Live fill:#15121F,stroke:#C77DFF,color:#F4F4F6
```

## 1. Multi-Modal Planner: RAPTOR + Async Facade (#194–#230)

- **Algorithm:** round-based public transit router (`app/src/lib/raptor.ts`) over the indexed bus pack (`app/src/lib/packIndex.ts` WeakMap indices), walking footpaths, Irish Rail legs (verified via movements stop lists, never name heuristics), and user shuttles (matched by stop proximity ≤ 400 m).
- **Execution model:** runs on the **main thread** behind the async `app/src/lib/plannerClient.ts` facade, with a 30 s query cache (returning cached itineraries with live re-timing only).
- **Worker gate:** moving RAPTOR into a Web Worker is intentionally deferred. A worker is only introduced if a 60 fps trace on target hardware shows a planning long task **> 50 ms**.
- **Parity & correctness:** `app/tests/plannerParity.test.ts` guards parity against the legacy planner; `app/src/lib/serviceClock.ts` keeps all service-day and post-midnight (`24:xx`) math in `Europe/Dublin` regardless of device timezone.

## 2. Co-Pilot & α-β ETA Fusion (#011–#014, #158, #341–#342)

- **Split delay semantics (#011):** `estimateRealWorldBus` separates `currentDelayS` (used for live map position) from `projectedDelayAtS(seq)` (current delay + lead-scaled traffic/weather/crawl penalties, used for downstream ETAs). Traffic is applied once and a bus's own probe is excluded from its own zone penalty (#013–#014).
- **1-D α-β filter with 3σ innovation gating (#158):** on-board ETA fusion combines GPS-projected delay, TFI live trip updates, and empirical segment running times (`gold/app-data/segments`). Innovations exceeding `3σ` are gated so teleporting or stale fixes do not pull the estimate.
- **Kalman upgrade gate (#342):** a full Kalman filter is deferred unless `reports/eta_accuracy.md` (evaluated via `src/commuteer/buses/eta_eval.py` on golden replays) shows a **≥ 15% MAE reduction** over α-β.
- **Uncertainty radius calibration (#341):** `src/commuteer/buses/radius_eval.py` calibrates `busUncertaintyRadiusM` against actual next-fix error to target 75–85% coverage (`reports/radius_calibration.md`).

## 3. Versioned Data Bundle (#085–#089, #095)

All dynamic timetable and statistical assets are delivered through the existing `bus_live` Lambda Function URL in `eu-north-1`:

| Part | Producer | Cadence | S3 Path | Size Constraint |
|---|---|---|---|---|
| `pack` | `app_timetable` Lambda: every bus calling within 40 km of Athlone, with all its stops (`pack.yml` is the manual route) | Daily | `gold/app-data/pack/<v>.json` | < 4 MB gzipped |
| `rail` | `app_timetable` Lambda: every Irish Rail train | Daily | `gold/app-data/rail/<v>.json` | < 4 MB gzipped |
| `shapes` | `app_timetable` Lambda (DP ≥ 6 m, deduped by `shape_id`) | Daily | `gold/app-data/shapes/<v>.json` | ≤ 420 KB raw |
| `bands` | Nightly `app_data` Lambda (28-day rolling, period-stratified, hierarchical shrinkage) | Nightly | `gold/app-data/bands/<v>.json` | < 4 MB gzipped |
| `segments` | Nightly `app_data` Lambda (empirical running/dwell times & typical traffic baseline) | Nightly | `gold/app-data/segments/<v>.json` | < 4 MB gzipped |

- **Endpoints:** `GET ?data=manifest` returns `{pack, shapes, rail, bands, segments: {version, etag, bytes}}`; `GET ?data=<part>&v=<version>` serves immutable gzipped JSON (`cache-control: max-age=31536000, immutable`, `ETag` / `304`). Each part stays **< 4 MB** to stay safely under the 6 MB Lambda Function URL response limit.
- **Client storage (`app/src/lib/dataBundle.ts`):** checks at most every 6 h on launch (TFI renumbers trips every few days, and live times are looked up by trip ID) (deferred until Wi-Fi under Save-Data, #304), stores parts in IndexedDB (no `@capacitor/filesystem`), swaps atomically (invalidating `packIndex` WeakMaps), and falls back to the bundled copy offline.
- **Release gate (#343):** `.github/workflows/release.yml` fails if the bundled pack expires in < 30 days without a newer manifest or if bands are > 14 days old.

## 4. Live Data Provider (`app/src/state/liveData.ts`, #147)

One shared `LiveDataPoller` coordinates all live feeds:

- **Cadences:** radar every **20 s** (60 s under Save-Data, #304), station boards every **60 s** (only while a board consumer is mounted), weather hourly.
- **Request efficiency:** single radar request per poll (`?bbox=…&trips=…`, #093) with `If-None-Match` / `304 Not Modified` (#100); concurrent calls to the same feed join the in-flight promise.
- **Backoff & lifecycle:** consecutive errors back off exponentially (`interval × 2^n`, capped at `×8`) and reset on success. Polling pauses when `document.visibilityState === "hidden"` or the map tab is hidden (#064), and refreshes immediately on `onResume` (#035).

## 5. Map Engine & Motion Core (#105–#150, #231–#238)

- **Basemap** (`map/basemap.ts`): OpenFreeMap vector tiles drawn by MapLibre GL under Leaflet, in the app's own light and dark colours and its own font. Place names step aside for the picked route (`keepClear`). Tiles go through the shared tile cache, so places seen before work offline. Without WebGL 2, or if no tile arrives in 9 s, it falls back to OpenStreetMap's ready-made pictures, inverted in CSS for the dark map. They need no key. Retina tiles are off in `lowfx` and Save-Data modes.
- **Layers:** static/per-poll routes, traffic zones, and stops render on `L.canvas`; at most 3 CSS-animated halos sit in a dedicated SVG pane; vehicle markers use keyed diffing (`VehicleLayer`) and glide on the single shared `frameLoop.ts` (#234) driven by `spring.ts` (#232).
- **Performance & materials:** see [`docs/design.md`](design.md) and [`docs/perf.md`](perf.md).

## 6. Android FGS Ride Mode & Wakelock Diet (#169–#176, #193, #340)

`LiveJourneyService.java` is the **single** background alert path (no `@capacitor/local-notifications`):

- **Foreground service types:** `specialUse|location` when `rideFgsLocation` is enabled. Started **only while the app is visible** (no background-location permission); if Android denies `location` start, it falls back cleanly to `specialUse`.
- **Wakelock diet (#174):**
  - *Idle commute follow (before departure window):* no 8 h wakelock. Uses inexact `AlarmManager.setAndAllowWhileIdle` alarms + a short 15 s partial wakelock per fetch (budget ≤ 0.5% / 30 min in Doze).
  - *Active ride:* bounded wakelock `min(remaining + 5 min, 2 h)` with adaptive GPS intervals (`riding-near` 5 s, `riding` 15 s; budget ≤ 4.0% / 30 min).
- **Android 16 Live Updates (#175–#176, #327):** uses `ProgressStyle` with orchid accent `0xFFC77DFF` and explicitly avoids `setColorized(true)` so system promotion is preserved.
- **Privacy (#340):** `AndroidManifest.xml` sets `android:allowBackup="false"` and `res/xml/data_extraction_rules.xml` excludes WebView `localStorage` and IndexedDB from cloud backup and device transfer. Commuteer's own API only sees a map bbox or followed trip IDs; the walking router, weather and place search get the coordinates or text they need. See [`docs/ops.md`](ops.md#privacy-340).

## 7. Feature Flags (`app/src/lib/flags.ts`, #005)

Risky surfaces ship behind per-device flags (off by default, toggleable in **Settings → Labs**):

| Flag | Surface |
|---|---|
| `raptor` | RAPTOR multi-modal journey planner |
| `island` | Live Island floating pill |
| `rideFgsLocation` | Android FGS `location` ride tracking |
| `liveUpdates` | Android 16 promoted Live Updates notification |
| `dataBundle` | Remote versioned data bundle (`?data=manifest`), on by default |

## 8. Brand Pipeline (#305–#332)

- **Single source:** [`app/src/brand.json`](../app/src/brand.json) defines all 13 colour tokens.
- **Deterministic generator:** `npm run icons` (`app/scripts/build-icons.mjs`) uses `@resvg/resvg-js` and `opentype.js` (outlining DM Sans 600 from `@fontsource/dm-sans` into `<path>` with no `<text>` nodes) to emit:
  - SVG masters (`logo.svg`, `logo-mark.svg`, `logo-16.svg`, `logo-mono.svg`, `logo-16-mono.svg`, `logo-lockup.svg`)
  - Web/PWA icons (`favicon.svg`, `favicon.ico`, `icon-192.png`, `icon-512.png`, `maskable-512.png`, `apple-touch-icon.png`)
  - Android VectorDrawables (`ic_launcher_foreground.xml`, `ic_launcher_background.xml`, `ic_launcher_monochrome.xml`, `splash_icon.xml`, `ic_stat_commuteer.xml`), legacy mipmap PNGs, and `res/values/colors.xml`
- **Automated checks:** safe-zone raster check (66/108 circle for adaptive foreground & splash pulse peak; 80% for maskable), pure-white alpha check on `ic_stat_commuteer.xml`, and `brandTokens.test.ts` verifying `styles.css` `:root` matches `brand.json`.

## 9. Data Sources & Licences (#274)

Commuteer uses **no third-party traffic feed** — traffic is inferred purely from live bus GPS probes and the server's own historical segment speeds.

| Source | Use | Licence |
|---|---|---|
| [TFI GTFS & GTFS-Realtime](https://developer.nationaltransport.ie/) | Bus timetables, stops, live trip updates and vehicle positions | National Transport Authority open data (CC BY 4.0) |
| [Irish Rail realtime API](https://api.irishrail.ie/realtime/) | Train times, positions, station boards and movements | Iarnród Éireann open data |
| [OpenStreetMap](https://www.openstreetmap.org/copyright) | Map data, fallback tiles, places and Nominatim search | © OpenStreetMap contributors, ODbL 1.0 |
| [OpenFreeMap](https://openfreemap.org/) | Vector map tiles, no key | © OpenMapTiles (CC BY 4.0), data © OpenStreetMap contributors |
| [Open-Meteo](https://open-meteo.com/) | Hourly and 15-min precipitation weather forecasts | CC BY 4.0 |
| [OSRM](https://project-osrm.org/) | Walking routes (`routed-foot`), and roads for rides without a published shape (`routed-car`) | OSRM (BSD-2-Clause) on OpenStreetMap data (ODbL) |

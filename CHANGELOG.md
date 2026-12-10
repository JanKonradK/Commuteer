# Changelog

All notable changes to Commuteer are documented in this file. Release notes for individual Android APKs also live in [`docs/releases/`](docs/releases/).

## [0.6.0] — Unreleased (Master Plan v2: M0–M8)

### Foundation & Correctness (M0–M1)
- Pinned `Europe/Dublin` service timezone in Vitest/CI and unified all service-day / post-midnight (`24:xx`) math in `serviceClock.ts`.
- Added React Testing Library + happy-dom harness, mini-pack fixture, golden weekday replay harness, WeakMap `packIndex`, feature flags (`Settings → Labs`), and Android CI (`assembleDebug lint test`).
- Fixed estimator semantics: split current vs projected delay, eliminated stale-fix inflation, traffic double-counting, and self-reinforcement loops; added feed clock-skew guard, loop-route windowed projection, block-reuse/teleport fix gate, skipped-stop handling, and stale-GPS recovery on resume.
- Lazy-loaded the ~450 KB rail delay model, cached Irish Rail stations/boards/movements with request deduplication, added Irish holiday/school calendar, honest "typical" traffic capping, Nominatim rate-limiting/LRU, OSRM foot routing, hardware Android back stack, and persistent mounted `MapView`.

### Backend Data Bundle & Cost Guards (M2)
- Expanded empirical delay bands to all Midlands routes on a rolling 28-day window with time-of-day stratification and hierarchical shrinkage.
- Added nightly empirical segment running-time & typical-speed tables inside the existing `bus_history` Lambda and weekly OIDC-authenticated pack/shapes refresh workflow (`.github/workflows/pack.yml`).
- Added versioned data bundle (`?data=manifest` + immutable gzipped parts < 4 MB, ETag/304) with IndexedDB atomic swap and bundled fallback.
- Added `vehicles_timestamp` staleness detection, server-side phantom vehicle filter, single-request bbox ∪ trips radar polling, conditional `If-None-Match` requests, storage v2 quota eviction, CloudWatch invocation/throttle alarms, and [`docs/ops.md`](docs/ops.md).

### Map Engine & Motion Core (M3)
- Added separate lazy `bus-shapes.json` (Douglas-Peucker ≥ 6 m), CARTO dark tiles with OSM invert fallback, Canvas route/zone/stop layers with ≤ 3 SVG halos, keyed `VehicleLayer` marker diffing, and unified `LiveDataPoller`.
- Built bespoke motion core: `spring.ts` (semi-implicit Euler, `snappy`/`gentle`/`bouncy`), single `frameLoop.ts`, `useReducedMotion`, `Odometer`, `Ring`, `Sparkline`, `BottomSheet` (spring snaps + Leaflet gesture arbitration + keyboard a11y), and `SegmentedControl`.

### Co-Pilot, Live Island & Android Ride Mode (M4)
- Added persistent `rideStore` with process-death recovery, 1-D α-β ETA fusion with 3σ innovation gating, automatic ride detection, missed-connection live alerts, and `LiveIsland` floating pill (compact/expanded/edge-pill states).
- Added Android FGS ride mode (`specialUse|location`), wakelock diet (inexact `setAndAllowWhileIdle` alarms when idle, bounded wakelock during active rides), Android 16 Live Updates notifications, and [`docs/perf.md`](docs/perf.md).

### Multi-Modal Planner (M5)
- Added RAPTOR multi-modal planner on the main thread behind async `plannerClient` with 30 s plan cache, arrive-by support, saved places & recents, accent-folded local search with Irish aliases, A1/A2 headway cards and timing-point grid, missed-connection fallbacks, and N-leg journey following.

### Glass Material, UI Polish & Accessibility (M6)
- Introduced Palette v2 with OKLCH hue/contrast enforcement (`palette.test.ts`), Obsidian glass & Smoked frost materials, pan-time solid-tint swap (`html.map-moving`), measured frame-time probe (`perfMode.ts` -> `html.lowfx`), and Save-Data mode (`isSaveData`).
- Added `RouteBadge` (WCAG ≥ 4.5:1 text), `Skeleton` shimmer loaders, `AboutView` with model provenance & licences, `useStagger`, `useFlip`, `Toast`, route-level code splitting, reduced-motion verification, and nightly Playwright visual regression workflow.
- Documented design system in [`docs/design.md`](docs/design.md).

### Brand Identity: "The Loop" (M7)
- Promoted `app/src/brand.json` as single source of truth; added deterministic `npm run icons` (`build-icons.mjs`) generating all SVG masters, outlined DM Sans lockup, PWA icons, Android adaptive/monochrome/splash VectorDrawables, status-bar icon, `colors.xml`, and safe-zone checks.
- Added `<BrandLogo />`, Android 12+ animated SplashScreen, native-aware pre-JS splash, and [`docs/brand/commuteer-brand.md`](docs/brand/commuteer-brand.md).

### Evidence, Privacy & Release Gates (M8)
- Hardened Android privacy (`allowBackup="false"` and `data_extraction_rules.xml` excluding WebView storage/IndexedDB).
- Added uncertainty radius calibration (`reports/radius_calibration.md`), fused-ETA accuracy evaluation (`reports/eta_accuracy.md`), pack/bands freshness release gates, and [`docs/architecture.md`](docs/architecture.md).

---

## Prior Releases

- **[0.5.0](docs/releases/v0.5.0.md)** — Live bus tracking ("3 stops away"), full-screen OpenStreetMap view, background live journey notification with alerts, 30 s live bus freshness, quieter orchid-accented UI.
- **[0.4.0](docs/releases/v0.4.0.md)** — "Under way now" active trip tracking ("I'm on this bus"), 6-hour transfer weather strip with driest-hour highlight, connection catch odds.
- **[0.3.0](docs/releases/v0.3.0.md)** — Redesigned three-tab floating navigation (Commute, Timetables, Settings) and lighter battery usage.
- **[0.2.4](docs/releases/v0.2.4.md)** — Automatic phone GPS location updates on the Commute tab.
- **[0.2.3](docs/releases/v0.2.3.md)** — Position-aware commute tracking and saved chosen journey.
- **[0.2.2](docs/releases/v0.2.2.md)** — Live bus + shuttle commute route calculation with per-leg time sources.
- **[0.2.1](docs/releases/v0.2.1.md)** — Source labels for Irish Rail stop updates, model estimates, and bus live updates; Time details view.
- **[0.2.0](docs/releases/v0.2.0.md)** — First public release: on-device train arrival-range predictions, Midlands live buses, custom shuttle timetables, two-leg commutes, and in-app GitHub Releases updater.

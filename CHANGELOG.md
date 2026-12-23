# Changelog

All notable changes to Commuteer are documented in this file. Release notes for individual Android APKs also live in [`docs/releases/`](docs/releases/).

## [Unreleased]

## [0.8.0] — 2026-12-23

The map is the home screen, every bus has its own colour, and trains and all bus routes work offline. Notes: [`docs/releases/v0.8.0.md`](docs/releases/v0.8.0.md).

### Added
- The map is the home screen: it draws the best route home along its real roads, with the other routes in a panel below. Pick one to see it, or follow it for live notifications.
- A new map, drawn in the app's own light and dark colours from OpenFreeMap's tiles. Place names move out of the way of your route, and areas you have seen work offline.
- Planned trips show every step, and draw buses on the roads they take instead of straight lines.
- Light and dark looks that follow the phone. Settings → Appearance can hold one.
- When the usual route cannot get you there today, other ways there come first, and can be shown on the map.
- Search results show which routes serve each stop, and list places nearby first.
- **All routes** and **All lines**: browse and search every bus route (Athlone town, from Athlone, nearby) and train line, with today's and tomorrow's trips stop by stop.
- The full Irish Rail timetable, offline: trains now show for the next 24 hours instead of 90 minutes, with live times laid over them, and journey plans can use later trains and changes of train.
- Bus routes are complete, end to end, instead of stopping 40 km from Athlone. Adds routes 721, 322 and 323X.
- Timetables update themselves daily (on by default). TFI renumbers its trips every few days, which had silently switched off live tracking for most buses.
- Trip recorder (Settings, off by default): saves the phone's position every second while you travel, for better bus models. GPS stays off between trips: a hardware motion sensor wakes it, and it only records at vehicle speed. Trips stay on the phone until you share them.
- `commuteer-buses rides`: matches recorded trips to the buses they were on, giving stop times to the second.

- Every bus route has its own colour: on its number, its label on the map and its line. The way home is drawn in the colours of what you ride, and so are its steps.
- Timetables show tomorrow's buses, trains and shuttles once today's have gone.
- **I'm on a bus** lists every running bus, nearest first and with its distance, with a search.
- Tap a bus on the map to see the road it takes.
- The ends of the route on the map say when you leave and arrive, and the place you change at is named.
- Timetable rows say how long the trip takes. When every bus is the same route, it is named once, over the list.
- Settings shows each part of the commute as From and To, with a button that swaps them.
- A button brings the whole route back after you have moved the map.
- While you follow a trip, picking another offers to switch to it.
- Tap a bus to see it together with its next stop and when it gets there. Main streets are named from further out, and the river and small streets more often.
- **Which bus are you on?** starts with the buses within 3 km and says when there are none; the others are one tap away. A bus only placed by the timetable has an outlined number.
- Plan for later: **Leave now** on a planned trip opens the time to leave or to arrive by.
- A stop you tap in a list is shown on the map, and the map goes back when you close it.
- When a change is tight, the trip says when you would arrive if you miss it ("55% chance to connect, or arrive 10:25"), and its stops say which ride that is.
- A stop with nothing in the next hour shows its next departure.
- What matters most in a plan (fastest, least walk and so on) is one button that opens the five choices.
- A bus away from its usual road says which stop it should reach next, and any tapped bus can start a plan to where it ends.

### Fixed
- Leaving the planner showed a shrinking square of map on empty land. A far view of the map now fills in until the rest is there.
- On short phones the Follow button cut through the first trip.
- A bus you tapped that dropped out of the live data left an empty panel. The panel now stays and says so.
- Buses you would not take flashed on the map while a trip was being planned.
- With the panel fully up, the map buttons stayed half faded for a moment.
- An estimated bus looked like a live one once you picked it. It stays outlined.
- A planned trip that starts on foot from somewhere else now marks where it starts.
- Swapping direction with a trip open left the panel at the wrong height.
- **I'm on a bus** showed twice when search was open.
- A trip planned for another day was timed by today's clock and today's live buses: it could read "08:52 – 08:52" and show a bus already on the road. It now goes by that day's timetable.
- Looking at the way back stopped following your trip. It now goes on, and swapping again brings it back.
- Tapping a bus on a stop's board started a ride on it, even one an hour away. It now shows the bus, when it is on the map.
- **Which bus are you on?** said "None within 3 km" under a bus next to you.
- "I'm on bus" was offered for trips on another day, and after the bus had arrived.
- Swapping direction could show the wrong names for a moment, or an empty panel. The way back is now worked out ahead and shows at once.
- The road to West Yard comes with the app, instead of a straight line whenever the public road router is down.
- Buses without live GPS could be drawn beside their road.
- **Stops on A1 and A2** did nothing during a ride or with a trip planned.
- A bus waiting at its first stop said that stop was next. It now says when it leaves.
- Turning the phone on its side with the panel folded left it empty. On its side, the list of trips could not be scrolled.
- Opening a trip low in the list left its last stops under the button.
- After changing the places of a planned trip, the old trip stayed until the new one was ready, or for good when planning failed. It now goes at once, and a failure can be tried again.
- The arrow of a bus without live GPS could point off its road. All arrows now follow the road ahead as you see it at that zoom, and have a shape that cannot be read three ways.
- During a ride, the names of two stops close together covered each other.
- The logo on the About page was white on white in the light look.
- A late trip that waited at the change until morning was offered before the morning trip.
- A bus was called off its route when it was on a road the timetable's straight lines cut across. It is now measured from the real road.
- A bus on the map could glide past its next stop, and out of view, while the panel still said it was on the way there.
- Trains waiting to start could show as over 100 minutes early on the map. They now show no delay.
- In the evening, morning buses said "No connection": tomorrow's shuttles were never looked up.
- On Android, Appearance → Auto always showed the dark look. It now follows the phone, and changes with it.
- Phones with Data Saver or "reduce transparency" on got no animation at all. Only the app's own setting, or the phone's reduced-motion setting, turns it off now.
- The map's layers open while you ride or plan a trip, and a place you tap on the map gets a pin.
- Boarding a bus that is far away says it is being looked for, instead of showing an empty panel.
- Centring the map on you, or on the bus you are riding, no longer puts it behind the panel.
- A train's journey time matches the times shown, not the timetable's.
- During a ride, the other tabs now show the minutes left above the tab bar. The bar existed but was never given the ride.
- The map no longer shows "API KEY REQUIRED": it no longer uses CARTO's tiles.
- Countdowns lost their spaces ("in55min").
- Plans no longer board a bus at a set-down-only stop, or leave it at a pick-up-only one.
- Train cards no longer show a "100%" on-time chance: the model caps its odds at 95%, so the shown figure now stays within 10–90%.
- Feed and GPS ages round before choosing a unit, so 58–59 s reads "1 min ago" instead of "60 s ago"; MapView and LiveBus now share `lib/format` instead of their own copies.
- "Now", countdowns, weekdays and train dates use Irish time everywhere, so a phone set to another time zone no longer shows buses an hour off. The ride notification does too.
- Place, stop and station names are escaped in map tooltips: OpenStreetMap names can no longer become markup.
- Bus delay examples were picked by how far away the bus *really* was, which gave the answer away: earlier bus-model scores were too good. Rows are now sampled by the clock, using only what was known at that moment, which also needs far fewer snapshots a day.
- Route bands work again with TFI's new route IDs (`2_466_c_a`, since November 2026); they were stored under names the app could not find.

### Changed
- New, calmer look: white or navy surfaces and one blue for what you can do or have picked. Colour is for the buses: each route has its own; amber and red mean trouble. The map is toned down so the route stands out. See [`docs/design.md`](docs/design.md).
- **All routes** and **All lines** open from the row of saved pairs, which leaves room for one more departure. Diagnostics moved into About.
- Three tabs instead of four: Commute is now part of the map.
- The map panel can be dragged from anywhere on it, and rises just far enough to show an opened trip. The route stays in view as it moves, and the panel stops under a whole card.
- New typeface, Google Sans Flex, bundled so it works offline.
- Buttons, switches, lists and panels share one rounded style, with 48 px touch targets and text of at least 14 px outside map labels. Buttons spring when pressed, rows open smoothly, and nothing keeps moving at rest.
- During a ride, the panel leads with your next stop, or the one you are getting off at, and the minutes to it.
- The map runs up behind the status bar, Layers and My location share one control, and panels grow out of the button that opened them.
- New icon set, drawn for the app: solid shapes for things, lines for actions, and tab icons that fill in when chosen.
- Buses close together on the map share one label with a coloured part each. Tap a part to pick that bus.
- Map layers moved from a row of chips into one Layers panel, with the explanation of the marks under it.
- A departure that TFI lists twice with the same times between your stops shows once.
- Buses, trains and shuttles use one compact row each: times, route, and when it is likely to arrive. Tap for the range and the map buttons.
- The map shows uncertainty circles only for the vehicle you select, unless you turn on Accuracy.
- Bus arrival ranges are rebuilt from 28 days of data (22 November to 19 December) instead of one, and cover 17 of the app's routes on their own instead of 6. The bundled file is 74 KB instead of 486 KB.
- The nightly bus history job streams its work: about 1 GB of memory instead of 3.4 GB. It runs after the timetable snapshot, handles days when TFI renumbers its trips, and leaves the app's ranges to a separate job that adds up small daily summaries.
- Bus feeds are polled every 60 s again, the limit in TFI's usage policy. At 30 s (since 18 November) about one poll in six was refused.
- The rail collector reads Irish Rail over HTTPS.
- The privacy notes list the third parties the phone contacts (walking router, Open-Meteo, Nominatim, map tiles) and what each receives.
- The weekly pack refresh and the visual regression check on GitHub run by hand only: the first is done daily on AWS, the second has no reference pictures yet. Both failed every time.
- Build tools updated for security fixes (`npm audit fix`, no breaking upgrades).

## [0.7.0] — 2026-12-11

Road-following bus routes (311 GTFS shapes), a GPS road-track recorder that refines them, and the upgraded map/UI on by default. Notes: [`docs/releases/v0.7.0.md`](docs/releases/v0.7.0.md).

## [0.6.0] — 2026-12-10 (Master Plan v2: M0–M8)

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

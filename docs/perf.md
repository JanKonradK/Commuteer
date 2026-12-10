# Commuteer Performance, Animation & Battery Protocol

Covers master-plan items **#150** (60 fps map protocol), **#193** (Android battery protocol), and **#253** (blur and animation budget).

## 1. Frame-time & Animation Budget (#150, #253)

| Metric / Rule | Target / Limit | Enforcement |
|---|---|---|
| Pan with 60 live markers | p95 frame ≤ 16.7 ms (60 fps) | `VehicleLayer` keyed diffing (#110), `L.canvas` vectors (#113), pan-time solid-tint swap (#251) |
| Sheet fling & island morph | p95 frame ≤ 16.7 ms | Single `frameLoop.ts` (#234) + `spring.ts` (#232) |
| Simultaneously blurred layers | ≤ 3 (top bar, sheet, dock) | Modals use solid scrim; glass disabled during pan (`html.map-moving`) |
| Max `backdrop-filter` blur | ≤ 12 px | `.glass` 12 px, `.glass-frost` 10 px (#248–#249) |
| Animated properties | `transform` and `opacity` only | No layout reads/writes in rAF; `will-change` only while actively animating |
| Map DOM node count (60 buses) | < 300 nodes | Vectors on Canvas, ≤ 3 SVG halos in dedicated `halo` pane (#113) |
| Frame-time probe threshold | p90 > 24 ms in glass-on window → `html.lowfx` | `perfMode.ts` (#252), 3 s non-pan sample window, 60 s fallback |

### 60 fps Verification Procedure (Remote DevTools on Android WebView)

1. Connect an Android device (include a 3–4 GB RAM mid-range handset) with USB debugging and open `chrome://inspect`.
2. Load the map tab with 60 active markers (real Midlands feed or golden replay fixture).
3. Record a 10 s Chrome Performance trace for each scenario:
   - **Pan & pinch-zoom** across Athlone with 60 markers (`html.map-moving` must remove `backdrop-filter` and show zero backdrop re-rasterization).
   - **BottomSheet fling** (collapsed → half → expanded → collapsed).
   - **LiveIsland morph** (compact ↔ expanded) and pan-time edge-pill collapse.
4. Repeat on the 3–4 GB device with `html.lowfx` toggled off and on (and verify `perfMode.ts` auto-selects `lowfx` when p90 > 24 ms).
5. Confirm:
   - p95 frame time ≤ 16.7 ms (≥ 55 fps during fast pan).
   - ≤ 3 blurred compositor layers at rest, 0 during pan.
   - 0 rAF callbacks when idle (`frameLoop.ts` stops when all springs rest and tab is hidden).

## 2. Android Battery Protocol (#193)

| Scenario (30 min, mid-range Android) | Budget | Key Mechanism |
|---|---|---|
| Active ride mode (FGS `specialUse\|location`) | ≤ 4.0% / 30 min | Bounded wakelock (`min(remaining + 5m, 2h)`), adaptive location profiles (`riding-near` 5 s, `riding` 15 s) |
| Idle commute follow (screen off, Doze) | ≤ 0.5% / 30 min | No 8 h wakelock (#174); `AlarmManager.setAndAllowWhileIdle` + 15 s fetch wakelock |
| Idle map (foreground, no ride) | ≤ 1.0% / 30 min | 20 s radar poll with ETag/304 (#100), paused when hidden (#064), `idle` 60 s location |

### Battery Historian & Doze Verification Procedure

1. Reset battery stats: `adb shell dumpsys batterystats --reset`.
2. **Idle-follow Doze test (30 min, screen off):**
   - Start following a commute departing in > 45 min, lock the screen, and force idle:
     `adb shell dumpsys deviceidle force-idle`
   - Verify ticks fire with gaps ≤ 10 min and transition into the active window at `departure - SOON_MS` on time.
   - Verify drain ≤ 0.5% / 30 min and zero long-held partial wakelocks.
3. **Active ride test (30 min):**
   - Start a ride on API 34 and API 36, lock the screen, verify stop alerts fire and Android 16 Live Updates status-bar chip updates.
   - Verify drain ≤ 4.0% / 30 min.
4. Export bugreport (`adb bugreport`) and inspect in Battery Historian.

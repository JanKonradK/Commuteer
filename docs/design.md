# Commuteer Design System

Covers master-plan items **#246** (palette v2), **#247** (route-vs-status colour rule), **#248–#252** (glass materials, pan-time swap, measured low-power mode), and **#253** (blur and animation budget, shared with [`docs/perf.md`](perf.md)). Brand geometry and icon rules live in [`docs/brand/commuteer-brand.md`](brand/commuteer-brand.md).

## 1. Colour Roles & OKLCH Rules (#246, #247)

Single source of truth: [`app/src/brand.json`](../app/src/brand.json), mirrored in `app/src/styles.css` `:root` and enforced by `app/tests/palette.test.ts` and `app/tests/brandTokens.test.ts`.

### Role separation

- **Route identity** (`--route-a1`, `--route-a2`, `--route-rail`, plus vetted official pack colours): fills route lines, route badges (`RouteBadge`), and vehicle markers.
- **Status** (`--good`, `--warn`, `--bad`): appears **only** as text chips, rings, or icons paired with text/pattern — **never** as a vehicle marker fill or route badge fill (#247, #338).
- **"You" / Accent** (`--orchid`): reserved for the rider puck, active selection, focus rings (`:focus-visible`), and primary CTAs — never used for route lines.
- **Surfaces & decorative**: `--obsidian` (`#0B0B10`) is the base canvas, `--charcoal` (`#121219`) is raised flat content, `--tile-top` (`#15121F`) is the icon tile gradient top, and `--ultraviolet` (`#7B5CFF`) is decorative glow only (never text).

### Palette table (OKLCH hue & WCAG contrast on dark surfaces)

| Token | Hex | Role | OKLCH Hue / Chroma | Contrast on `#0B0B10` | Contrast on `#121219` |
|---|---|---|---|---|---|
| `--obsidian` | `#0B0B10` | Base surface, splash, theme colour | achromatic | — | — |
| `--charcoal` | `#121219` | Raised flat cards and reading surfaces | achromatic | — | — |
| `--tile-top` | `#15121F` | Brand tile / adaptive icon gradient top | decorative | — | — |
| `--ultraviolet` | `#7B5CFF` | Atmospheric glow (decorative only) | 284° / 0.23 | 4.50:1 | — |
| `--orchid` | `#C77DFF` | Accent / "you" (puck, selection, focus, CTA) | 308.6° / 0.19 | **7.30:1** | ≥ 4.5:1 |
| `--route-a1` | `#38D6F5` | A1 loop route | 214.5° / 0.14 | **11.32:1** | ≥ 4.5:1 |
| `--route-a2` | `#8FA2FF` | A2 loop route (periwinkle) | 273.8° / 0.13 | **8.21:1** | ≥ 4.5:1 |
| `--route-rail` | `#B8C4D6` | Rail (steel, achromatic + `rail-front` icon) | C = 0.029 (exempt) | **11.13:1** | ≥ 4.5:1 |
| `--good` | `#46C795` | On time / free-flowing | 163.7° / 0.13 | ≥ 4.5:1 | ≥ 4.5:1 |
| `--warn` | `#F0A83C` | Slightly late / moderate | 73.0° / 0.15 | ≥ 4.5:1 | ≥ 4.5:1 |
| `--bad` | `#FF5A48` | Late / heavy / severe | 29.5° / 0.21 | ≥ 4.5:1 | ≥ 4.5:1 |
| `--fg` | `#F4F4F6` | Primary text and wordmark | achromatic | ≥ 17:1 | ≥ 16:1 |
| `--mono` | `#FFFFFF` | Monochrome icons / light badge text | achromatic | 19.6:1 | 18.6:1 |

### Automated OKLCH & contrast invariants (`palette.test.ts`)

1. **Hue separation (route vs status):** every chromatic route colour (OKLCH chroma `C ≥ 0.05`) must be at least **40°** in hue from `--good` (163.7°), `--warn` (73.0°), and `--bad` (29.5°). Achromatic route colours (`C < 0.05`, e.g. `--route-rail` steel) are exempt and pair with an icon.
   - *Rejected colours:* old emerald A2 `#3EE6A0` (160.5°, only 3.2° from `--good`), coral `#FF7F6E` (38.3°, only 8.8° from `--bad`), and rail amber `#F5B83D` (80.8°, only 7.8° from `--warn`).
2. **Accent separation:** `--orchid` must differ from every chromatic route colour by `≥ 30°` in hue or `≥ 0.10` in OKLCH lightness `L` (otherwise a white + obsidian casing is required).
3. **Text contrast:** every text/glyph token must achieve **≥ 4.5:1** WCAG contrast on both `--obsidian` and `--charcoal`. `--faint` is never used for text.
4. **RouteBadge text (`RouteBadge.tsx`):** picks whichever of `--obsidian` (`#0B0B10`) or `--mono` (`#FFFFFF`) yields higher contrast against the badge fill, guaranteeing **≥ 4.5:1** for every brand and official route colour.

## 2. Glass Materials (#248–#250, #275)

Glass is used **only on floating chrome** over the map or viewport (map top bar, bottom sheet, navigation dock, FAB capsule, Live Island, toasts). Reading content (timetables, settings, about, cards) stays flat on `--obsidian` / `--charcoal`.

Only **two** glass materials exist:

| Material | Class | Background | Backdrop Filter | Border / Shadow |
|---|---|---|---|---|
| **Obsidian glass** | `.glass` | `rgba(16, 16, 22, 0.62)` | `blur(12px) saturate(140%)` | `1px solid rgba(255, 255, 255, 0.08)`, inset `0 1px 0 rgba(255, 255, 255, 0.07)`, drop `0 18px 44px -22px rgba(0, 0, 0, 0.9)` |
| **Smoked frost pill** | `.glass-frost` | `rgba(255, 255, 255, 0.07)` | `blur(10px) saturate(130%)` | `border-radius: 999px`, inset `0 1px 0 rgba(255, 255, 255, 0.12)` |

- **No-blur fallback (#250):** `@supports not (backdrop-filter: blur(1px))` swaps `.glass` and `.glass-frost` to a solid `color-mix(in srgb, var(--charcoal) 96%, transparent)`.
- **Day-map variant (#275):** `.day-map` swaps floating chrome over light basemap tiles to light frost (`rgba(255, 255, 255, 0.72)` with dark text) so labels remain legible.
- **Atmospheric depth (#255):** static radial gradients on `body` (6% orchid top-left, 4% cyan bottom-right over `--obsidian`).

## 3. Blur & Animation Budget (#253)

Shared budget with [`docs/perf.md`](perf.md):

- **≤ 3 simultaneously blurred layers** on screen at any time (top bar, bottom sheet, dock). Modals use a solid scrim rather than adding a 4th blur layer.
- **Max blur radius ≤ 12 px** (12 px on `.glass`, 10 px on `.glass-frost`).
- **Compositor-only animation:** only `transform` and `opacity` animate; progress bars use `scaleX()`, pulses use pseudo-element `transform`/`opacity` (never animated `box-shadow` or `width`).
- **`will-change` discipline:** applied only while a layer is actively animating (e.g. during FLIP reorder or active drag) and cleared at rest.

## 4. Pan-Time Solid-Tint Swap (#251) & Measured Low-Power Mode (#252)

### Pan-time swap

To prevent GPU backdrop re-rasterisation while panning/zooming Leaflet:

- `MapView` adds `html.map-moving` on `movestart`/`zoomstart` and removes it **150 ms** after `moveend`.
- While `html.map-moving` is set, `.glass` and `.glass-frost` switch to `backdrop-filter: none; background: rgba(16, 16, 22, 0.88)`.
- `LiveIsland` collapses to a 14 px right-edge pill while `map-moving` is active and restores 600 ms after `moveend` (instantly under reduced motion).

### Measured low-power mode (`perfMode.ts`)

No device-memory guesses. `html.lowfx` is enabled when any of four signals holds:

1. User Settings toggle ("Low-power effects").
2. OS `prefers-reduced-transparency: reduce`.
3. `navigator.connection.saveData === true` (#304, which also caps radar polling to 60 s and defers data-bundle downloads until Wi-Fi).
4. **Runtime frame-time probe:** samples 3 s of `requestAnimationFrame` deltas while glass is visible and the map is **not** panning (first marker-glide window after radar load, plus first sheet drag). If `p90 > 24 ms`, `perf-tier = "lowfx"` is persisted for the current app version and re-probed after an app update. If no full sample completes within 60 s, glass stays on and nothing is persisted so the next launch probes again.

Under `html.lowfx`: `backdrop-filter` is disabled, halos are static, shadows are flattened, shimmers stop, `@2x` tiles are off, and `useReducedMotion()` returns `true`.

## 5. Motion & Reduced Motion (#231–#234, #335)

- **One integrator, one loop:** all interactive motion (sheet, Live Island, Odometer, Ring, marker glide, Toast, SegmentedControl pill) runs through `app/src/motion/spring.ts` (semi-implicit Euler, 1/120 s substeps; presets `snappy` 420/38, `gentle` 170/26, `bouncy` 300/20) on the single `app/src/motion/frameLoop.ts` (stops completely when idle or hidden).
- **Fire-and-forget CSS:** uses `--dur-1` (120 ms), `--dur-2` (200 ms), `--dur-3` (320 ms), `--ease-out`, and `--ease-spring` (24-point `linear()` sampled from k=300 / c=30).
- **Reduced motion:** `useReducedMotion()` (`prefers-reduced-motion: reduce` OR Settings override OR `html.lowfx`) makes springs resolve in 1 frame at target, odometers swap instantly, halos static, skeletons static, and Live Island morphs instant.

# Icon QA matrix (#332, M7 gate)

Capture each screenshot into this folder with the file name shown, then tick the box and sign off below. Automated prerequisites: `npm run icons` (safe-zone check green) and `npx vitest run tests/brandAssets.test.ts`.

| ✔ | Check | Device / API | File | Pass criteria |
|---|---|---|---|---|
| ☐ | Favicon 16 px | Chrome tab, light + dark | `favicon-16.png` | C and node separate, optically centred |
| ☐ | Favicon 32 px | Chrome tab / bookmarks | `favicon-32.png` | Crisp, no mush |
| ☐ | Status icon 24 dp | Pixel, API 34 | `status-24dp.png` | White loop + node; no grey square |
| ☐ | Notification accent | API 34 + API 36 (Live Updates) | `notification-accent.png` | Orchid accent, promotion intact (#327) |
| ☐ | Launcher, light wallpaper | Pixel, API 34 | `launcher-light.png` | Dark tile, mark centred |
| ☐ | Launcher, dark wallpaper | Pixel, API 34 | `launcher-dark.png` | Tile edge visible, mark centred |
| ☐ | Themed icon | Pixel, API 33+ themed icons on | `themed.png` | Tinted loop + node |
| ☐ | Circle mask | Pixel launcher | `mask-circle.png` | Nothing clipped |
| ☐ | Squircle mask | Samsung One UI | `mask-squircle.png` | Nothing clipped |
| ☐ | Legacy launcher | API 24 emulator | `launcher-api24.png` | New tile icon (round + square) |
| ☐ | Splash | API 24 | `splash-api24.png` | Static mark on obsidian, no ring, no white frame |
| ☐ | Splash | API 34 | `splash-api34.mp4` | Animated pulse, no clipping, single splash |
| ☐ | Splash | API 36 | `splash-api36.mp4` | Animated pulse, single splash |
| ☐ | Web pre-JS splash | Chrome, 6× CPU throttle | `web-prejs.png` | Mark with pulse on obsidian, not white |
| ☐ | Maskable preview | maskable.app / DevTools | `maskable.png` | Mark inside the safe zone for all shapes |
| ☐ | Manifest | Chrome DevTools → Application | `manifest.png` | No warnings |

Sign-off: ____________________  Date: __________

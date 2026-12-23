# Commuteer design

The map, and the best routes home. Everything else stays quiet so those two read at a glance, outdoors, with one hand. Tokens live in [`app/src/styles.css`](../app/src/styles.css) (`:root` for light, `:root[data-theme="dark"]` for dark) and [`app/src/brand.json`](../app/src/brand.json). Icon and logo rules are in [`brand/commuteer-brand.md`](brand/commuteer-brand.md).

## Colour

Surfaces are neutral: white panels on a pale page by day, navy by night. The theme follows the phone; Settings → Appearance can hold one ([`lib/theme.ts`](../app/src/lib/theme.ts)). Colour is kept for three things:

| Colour | Token | Meaning |
|---|---|---|
| Blue `#2563EB` | `--accent`, `--tint`, `--chosen` | What you can do, and what you have picked: the main button, the picked card, the chosen tab |
| A colour per bus route | `BUS_COLORS` in `brand.ts`, `--route-a1`, `--route-a2` | What you ride: the number, the label on the map, the line and the steps |
| Amber, red | `--warn`, `--bad` | Trouble only, always with words |

- The route colours are equally strong (OKLCH lightness about 0.5), so none shouts. A1 is teal, A2 purple, 466 green, the shuttle steel blue; buses that meet at Athlone station differ. None is red or amber. Trains are slate `#4A5872`. Surfaces and cards never take a route's colour, and neither do the dots of ordinary stops.
- Green appears as a small dot or word for live data and "on time". Good news needs no more.
- One blue button per view. **Follow 07:30 trip** is pale blue until 90 minutes before you leave: until then nothing is urgent.
- The same badge colours work in both themes, with white text.
- Lines on the dark map use a lighter version of their colour (`onMap` in `lib/theme.ts`), so the picked route is the strongest thing on it in both themes.
- `palette.test.ts` checks both themes: text at least 4.5:1 on every surface it is used on, surfaces without a cast, and route colours far from the warning ones.

## The home screen

- Opens on the picked route, drawn along its real roads from the first stop to the door, with its two ends named and timed, and the place you change at. Changing the pick moves the map.
- The panel lists the best routes. When they all go the same way, the way is said once, above them. Each says how long it takes (or how long until it leaves, within two hours), the time to change and how likely you are to make it. The picked one is pale blue with its departure time in blue; one button over the end of the panel follows it, and stays put whichever card is picked. Tap the card again for every stop, and for what comes next when the change is likely to be missed (under 80%): the panel rises to make room, scrolls just enough to show the last one, and goes back when you close it.
- Swapping direction shows the way back at once: it is planned ahead, and the line on the map stays. The two names in the title trade places. If the way back is not ready, the old list stays, faded, until it is. A trip you follow goes on being followed while you look at the way back.
- A trip that leaves tonight only to wait at the change until morning is left out when there is a morning one.
- When the usual route cannot get you there today, the planner's other ways come first.
- While the whole route is in view, only its own buses show. Zoom in and town lines, trains, other buses and stops return.
- Folded, the panel says when: "07:30 from Athlone Stn".
- The panel has four heights: folded, half (about 47% of the screen, ending under a whole card), as tall as an opened trip needs, and full. An opened trip leaves at least 118 px of map on all but short phones, and the route stays fitted to what is left on every frame, also under a dragging finger, until you move the map yourself. Then a third map button brings the route back. The shortcuts, then the map buttons, fade out with the room for them, and the route takes their place after that. The button over the panel's end slides down behind the tab bar when the first card would go under it. The panel slides, follows the finger from anywhere on it, keeps the speed of a flick, and can be caught on the way. A drag that reaches the top carries on as a scroll.
- During a ride the panel leads with the next stop and asks where you are getting off. Then it leads with that stop and the minutes to it. What you can change to at the next stop is listed with the chance to make it.
- Short phones: the shortcuts move into the search page, and "2 more" beside the destination opens the whole list. Sideways: tabs and panel stand on the left, the map keeps the rest.

## Map

- Filled label: live GPS. Outlined label: estimated from the timetable, also when picked or ridden. A number beside the route is minutes late (`+5`) or early (`−3`), shown from 2 minutes, in white like the rest of the label.
- Labels that would touch become **one label with a coloured part per bus**, in route order. Each part can be tapped. Past four, the rest read "3 more", which zooms in.
- The picked way is one line on real roads, each ride in its own colour, dotted where you walk. Lines have rounded bends, and lose bends smaller than 2 px from far away (`map/softLine.ts`).
- One line at a time: during a ride or a planned trip, the town lines step aside, also behind a tapped bus on another road.
- A label on top of your position or a stop's name steps aside, and fades out under the controls.
- The bus you picked or ride is filled with its colour, like its line, and never shares a label. Its panel says when its position is an estimate. A bus you tap is shown together with its next stop, which is named and timed. It steps off the next stop and points back to its place. Its arrow follows the road ahead over about 24 px, so a jog too small to see does not turn it. The road behind it is faded. A stop's name goes on the side where it hides the least of the road, another name or your own dot. When two names have no room, the next stop's stays. Away from its road it shows no minutes late. A circle round it shows only when its position is over a minute old, or with **How sure each position is** on.
- A bus moves along its road between positions, but never past its next stop.
- A stop picked from a list is ringed in its route colour and named, with that route on top, the other one faded and other stops hidden. Closing it brings the old view back.
- Places are centred in the part of the map you can see, not behind the panel.
- The map is drawn by the app (`map/basemap.ts`): pale land, blue water, quiet roads, names in the app's font. Main streets are named first, from town level. Names move out of the way of the picked route and of bus labels. Its two ends are named at its sides when it is tall, over and under it when it is wide. While the app moves the map, village names go, and come back once it rests. No name is cut by a panel, a button or the side of the screen.
- The map credit sits on the panel's edge and is always visible.

## Type and space

- Google Sans Flex with softly rounded ends (`ROND` 40), bundled so it works offline. Digits are fixed width.
- Times are the largest text. Text is at least 14 px, except map labels and the map credit.
- Capsules or circles for anything you press, 14 px corners for text fields, 18 px for route cards, 22 px for groups, 26 px for panels.
- Touch targets are at least 48 px. Map labels look 28 px high but take taps over 44 px.

## Icons

`app/src/icons.tsx` holds our own set, drawn on a 24 grid with round ends. Apple's SF Symbols may only be used on Apple platforms.

- **Things are solid** (bus, train, shuttle, places, weather, alerts). **Actions are lines** (search, close, swap, refresh).
- Tab icons are lines and fill in when chosen.
- One meaning per icon: the bent arrow is directions, the solid arrowhead is your location.

## Controls

| Control | Use |
|---|---|
| Tab bar | Map, Timetables, Settings. The map panel stands on it |
| Segmented control | Trains, Buses, Shuttles; Auto, Light, Dark |
| Choice buttons | Picking one value (Today, Tomorrow); the chosen one is pale blue |
| Switch | On or off. The whole row is the target |
| Route card | A way to get there. Tap to pick it, tap again for its stops |
| Pill with a chevron | Opens a tray under it, one at a time. Outlined in blue when it is not on its usual choice |
| Row with a chevron | Opens details in place (down) or a page (right) |

Copy is sentence case and says what happens.

## Motion

- **Nothing loops at rest.** The only continuous motion is a live bus travelling along its road.
- Motion answers a touch: the panel follows the finger and settles, the map moves to the route you picked, a card opens by growing, a button shrinks by 4%.
- What opens also closes: search, the bus picker and the planner leave in 120–150 ms (`motion/Leave.tsx`), their words first, and rows in an opening card fade in once most of their room is there.
- Between two scales the map turns on the one point both views share, so nothing swings across the screen (`map/glide.ts`). The town's lines fade out as you zoom away from them. While it zooms, a few large tiles underneath stand in for map that is not loaded yet (`FAR_ZOOM` in `map/basemap.ts`).
- What you pick changes colour at once; only its background fades, over 140 ms.
- `--dur-1` 80 ms, `--dur-2` 140 ms and `--dur-3` 220 ms cover controls and rows; the panel, an opening card and the map all move on one spring (stiffness 380, damping 38), so they arrive together.
- The map draws every frame of its own moves (`map/glide.ts`): lines and names keep their size, and there are no bare edges.
- Reduce motion turns all of it off. Limits are in [`perf.md`](perf.md).

// The app's own icon set, on a 24 grid with round ends and joins. Things (vehicles, places,
// weather, alerts) are solid shapes; actions (search, close, swap) are lines. Tab icons are lines
// that fill in when chosen. Lines get slightly heavier as an icon gets smaller, so every size
// looks the same weight as the text beside it. See docs/design.md.
import type { ReactNode } from "react";

/** A solid shape; overlapping subpaths cut holes. */
const solid = (d: string) => <path d={d} fill="currentColor" stroke="none" fillRule="evenodd" />;
/** A solid shape whose corners are softened by its own outline. */
const soft = (d: string, width = 1.6) => <path d={d} fill="currentColor" strokeWidth={width} />;

const CLOUD_HIGH = "M7.2 14.6a4.3 4.3 0 0 1-.7-8.54 5.9 5.9 0 0 1 11.2 1.3 3.65 3.65 0 0 1-.6 7.24Z";
const GEAR =
  "M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2Z";
const ROUTE_LINE = "M9 18.5h7.5a3.25 3.25 0 0 0 0-6.5h-9a3.25 3.25 0 0 1 0-6.5H15";

/** Train seen from the front. Also drawn on the map's own labels (vehicleLayer.ts). */
export const TRAIN_BODY =
  "M12 2c4.9 0 7.5 1.7 7.5 5.1v7.9a3.6 3.6 0 0 1-3.6 3.6H8.1A3.6 3.6 0 0 1 4.5 15V7.1C4.5 3.7 7.1 2 12 2ZM8.2 6.5A1.4 1.4 0 0 0 6.8 7.9v2.2a1.4 1.4 0 0 0 1.4 1.4h7.6a1.4 1.4 0 0 0 1.4-1.4V7.9a1.4 1.4 0 0 0-1.4-1.4ZM8.3 13.7a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5ZM15.7 13.7a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5Z";
export const TRAIN_RAILS = "m7.8 20.2-1.3 1.9M16.2 20.2l1.3 1.9";

const train = (
  <>
    {solid(TRAIN_BODY)}
    <path d={TRAIN_RAILS} />
  </>
);

const PATHS = {
  // ---- vehicles
  train,
  "rail-front": train,
  bus: (
    <>
      {solid(
        "M7.7 2.5h8.6A3.7 3.7 0 0 1 20 6.2v10.3a3 3 0 0 1-1.3 2.47v1.28a1.35 1.35 0 0 1-2.7 0v-.75H8v.75a1.35 1.35 0 0 1-2.7 0v-1.28A3 3 0 0 1 4 16.5V6.2a3.7 3.7 0 0 1 3.7-3.7ZM7.7 5.8a1.4 1.4 0 0 0-1.4 1.4v3.6a1.4 1.4 0 0 0 1.4 1.4h8.6a1.4 1.4 0 0 0 1.4-1.4V7.2a1.4 1.4 0 0 0-1.4-1.4ZM7.9 14.4a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5ZM16.1 14.4a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5Z",
      )}
      <path d="M1.8 8.5v2.5M22.2 8.5v2.5" strokeWidth={1.7} />
    </>
  ),
  shuttle: solid(
    "M4.6 5.3h9.2a3.6 3.6 0 0 1 2.95 1.54L19.1 10.2l1.32.5A2.5 2.5 0 0 1 22 13.04V15a2 2 0 0 1-2 2h-.2a2.9 2.9 0 0 0-5.8 0H10a2.9 2.9 0 0 0-5.8 0H4a2 2 0 0 1-2-2V7.9a2.6 2.6 0 0 1 2.6-2.6ZM5.3 7.8a1 1 0 0 0-1 1v1.4a1 1 0 0 0 1 1h3.2a1 1 0 0 0 1-1V8.8a1 1 0 0 0-1-1ZM12.3 7.8a1 1 0 0 0-1 1v1.4a1 1 0 0 0 1 1h3.36a.5.5 0 0 0 .41-.79l-1.42-2.03a1.35 1.35 0 0 0-1.11-.58ZM7.1 15.1a1.9 1.9 0 1 0 0 3.8 1.9 1.9 0 0 0 0-3.8ZM16.9 15.1a1.9 1.9 0 1 0 0 3.8 1.9 1.9 0 0 0 0-3.8Z",
  ),
  walk: (
    <>
      {solid("M13.4 1.9a2.1 2.1 0 1 0 0 4.2 2.1 2.1 0 0 0 0-4.2Z")}
      <path d="M12.3 9 11 14.2l3.3 2.7 1.2 4.6M10.5 16.8 9.3 19l-2.5 2.7M7.3 13.2l.9-2.7L12.3 9l2.2 3 3 1.2" />
    </>
  ),
  // ---- tabs (lines; FILLED has the chosen version)
  map: <path d="M9 4 4.3 5.9A1.9 1.9 0 0 0 3.1 7.7v10.1a1.3 1.3 0 0 0 1.8 1.2L9 17.3l6 2.7 4.7-1.9a1.9 1.9 0 0 0 1.2-1.8V6.2a1.3 1.3 0 0 0-1.8-1.2L15 6.7ZM9 4v13.3M15 6.7V20" />,
  commute: (
    <>
      <circle cx="6" cy="18.5" r="2.8" />
      <path d={ROUTE_LINE} />
      <circle cx="18" cy="5.5" r="2.8" />
    </>
  ),
  timetable: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3.2 2" />
    </>
  ),
  settings: (
    <>
      <path d={GEAR} />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  // ---- actions
  refresh: <path d="M19.8 12.6a7.9 7.9 0 1 1-2.2-6.2L20 8.7M20 3.7v5h-5" />,
  swap: <path d="M4 8h15M15.2 4.2 19 8l-3.8 3.8M20 16H5M8.8 12.2 5 16l3.8 3.8" />,
  plus: <path d="M12 5v14M5 12h14" />,
  close: <path d="m6.5 6.5 11 11M17.5 6.5l-11 11" />,
  search: (
    <>
      <circle cx="10.8" cy="10.8" r="6.8" />
      <path d="m20.2 20.2-4.5-4.5" />
    </>
  ),
  chevron: <path d="m6 9.3 6 6 6-6" />,
  next: <path d="m9.3 18 6-6-6-6" />,
  expand: <path d="M14 4h6v6M10 20H4v-6M20 4l-6.5 6.5M4 20l6.5-6.5" />,
  navigate: <path d="M5 20v-6.5A4.5 4.5 0 0 1 9.5 9H19M14.8 4.7 19.2 9l-4.4 4.3" />,
  target: soft("M20 4 4 10.7l7 2.3 2.3 7Z", 2.2),
  layers: (
    <>
      {soft("m12 3.5 8.5 4.5L12 12.5 3.5 8Z")}
      <path d="m3.5 12.2 8.5 4.5 8.5-4.5M3.5 16.3l8.5 4.5 8.5-4.5" />
    </>
  ),
  // ---- places
  pin: solid("M12 2.2a7.3 7.3 0 0 0-7.3 7.3c0 4.7 4.1 9.3 6 11.6a1.67 1.67 0 0 0 2.6 0c1.9-2.3 6-6.9 6-11.6A7.3 7.3 0 0 0 12 2.2ZM12 6.7a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6Z"),
  home: solid(
    "M10.3 3.15a2.7 2.7 0 0 1 3.4 0l6.4 5.2c.57.46.9 1.15.9 1.88V18.4a2.6 2.6 0 0 1-2.6 2.6H15.2a.7.7 0 0 1-.7-.7v-4.6a1.5 1.5 0 0 0-1.5-1.5h-2a1.5 1.5 0 0 0-1.5 1.5v4.6a.7.7 0 0 1-.7.7H5.6A2.6 2.6 0 0 1 3 18.4v-8.17c0-.73.33-1.42.9-1.88Z",
  ),
  work: solid(
    "M10 2.8h4a3 3 0 0 1 3 3V6.5h1.5A2.8 2.8 0 0 1 21.3 9.3v2.4H2.7V9.3A2.8 2.8 0 0 1 5.5 6.5H7V5.8a3 3 0 0 1 3-3ZM10 4.7a1.1 1.1 0 0 0-1.1 1.1v.7h6.2v-.7A1.1 1.1 0 0 0 14 4.7ZM2.7 13.4h7.4v.7a1 1 0 0 0 1 1h1.8a1 1 0 0 0 1-1v-.7h7.4v4.3a2.8 2.8 0 0 1-2.8 2.8h-13a2.8 2.8 0 0 1-2.8-2.8Z",
  ),
  school: (
    <>
      {soft("M12 4.5 2.7 9l9.3 4.5L21.3 9Z")}
      {solid("M6 13.1v3.5c0 1.9 2.7 3.4 6 3.4s6-1.5 6-3.4v-3.5l-5.2 2.5a1.85 1.85 0 0 1-1.6 0Z")}
      <path d="M21.3 9.3v5" strokeWidth={1.7} />
    </>
  ),
  star: soft("m12 3.6 2.5 5.2 5.7.8-4.1 4 1 5.7-5.1-2.7-5.1 2.7 1-5.7-4.1-4 5.7-.8Z", 1.8),
  // ---- status
  check: <path d="m5 12.5 4.6 4.6L19 7.4" />,
  "bell-line": <path d="M12 3.2a5.4 5.4 0 0 0-5.4 5.4c0 3.8-1.1 5.5-2.1 6.8a.9.9 0 0 0 .7 1.4h13.6a.9.9 0 0 0 .7-1.4c-1-1.3-2.1-3-2.1-6.8A5.4 5.4 0 0 0 12 3.2ZM9.9 20a2.4 2.4 0 0 0 4.2 0" />,
  bell: solid(
    "M12 2.2a6.3 6.3 0 0 0-6.3 6.3c0 3.6-1 5.2-2 6.5A1.7 1.7 0 0 0 5 17.8h14a1.7 1.7 0 0 0 1.3-2.8c-1-1.3-2-2.9-2-6.5A6.3 6.3 0 0 0 12 2.2ZM9.5 19.3a.5.5 0 0 0-.46.7 3.2 3.2 0 0 0 5.92 0 .5.5 0 0 0-.46-.7Z",
  ),
  alert: solid(
    "M9.7 3.9a2.65 2.65 0 0 1 4.6 0l7.4 13.1a2.65 2.65 0 0 1-2.3 3.95H4.6A2.65 2.65 0 0 1 2.3 17ZM12 7.9a1.25 1.25 0 0 0-1.25 1.34l.27 3.9a.98.98 0 0 0 1.96 0l.27-3.9A1.25 1.25 0 0 0 12 7.9ZM12 15.4a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5Z",
  ),
  offline: (
    <>
      <path d="M2.5 9.4A13.6 13.6 0 0 1 7 6.5M11.5 5.5a13.6 13.6 0 0 1 10 3.9M6 13a8.6 8.6 0 0 1 3.6-2.1M15.7 11.5A8.6 8.6 0 0 1 18 13M4 3.5l16.5 16.5" />
      {solid("M12 16.3a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 0 0 0-3.4Z")}
    </>
  ),
  // ---- weather
  sun: (
    <>
      {solid("M12 7.3a4.7 4.7 0 1 0 0 9.4 4.7 4.7 0 0 0 0-9.4Z")}
      <path d="M12 2.3v1.5M12 20.2v1.5M2.3 12h1.5M20.2 12h1.5M5.14 5.14 6.2 6.2M17.8 17.8l1.06 1.06M5.14 18.86 6.2 17.8M17.8 6.2l1.06-1.06" />
    </>
  ),
  moon: soft("M20 14.2A8.3 8.3 0 0 1 9.8 4 8.3 8.3 0 1 0 20 14.2Z"),
  cloud: solid("M7.2 18.8a4.7 4.7 0 0 1-.8-9.33 6.4 6.4 0 0 1 12.2 1.4 4 4 0 0 1-.7 7.93Z"),
  rain: (
    <>
      {solid(CLOUD_HIGH)}
      <path d="m8.2 17.7-1.3 3M12.7 17.7l-1.3 3M17.2 17.7l-1.3 3" />
    </>
  ),
  snow: (
    <>
      {solid(CLOUD_HIGH)}
      <path d="M7.5 17.8h.01M12 17.8h.01M16.5 17.8h.01M9.75 21h.01M14.25 21h.01" strokeWidth={2.4} />
    </>
  ),
  fog: (
    <>
      {solid(CLOUD_HIGH)}
      <path d="M5.5 17.7h13M8 21h8" />
    </>
  ),
  storm: (
    <>
      {solid(CLOUD_HIGH)}
      {soft("m12.7 16.6-3 3h3l-1.2 2.7 3.3-3.7h-2.9Z", 1)}
    </>
  ),
} as const;

export type IconName = keyof typeof PATHS;

const FILLED: Partial<Record<IconName, ReactNode>> = {
  map: soft("M3.7 7.3 7.4 5.8v11.5l-3.7 1.5ZM10.2 5.6l3.6 1.6v11.3l-3.6-1.6ZM16.6 7.1l3.7-1.5v11.5l-3.7 1.5Z", 1.5),
  commute: (
    <>
      {solid("M6 14.8a3.7 3.7 0 1 0 0 7.4 3.7 3.7 0 0 0 0-7.4ZM18 1.8a3.7 3.7 0 1 0 0 7.4 3.7 3.7 0 0 0 0-7.4Z")}
      <path d={ROUTE_LINE} strokeWidth={2.5} />
    </>
  ),
  timetable: solid(
    "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20ZM12 5.9a1.1 1.1 0 0 0-1.1 1.1v5c0 .38.2.73.52.93l3.2 2a1.1 1.1 0 0 0 1.17-1.86l-2.69-1.68V7A1.1 1.1 0 0 0 12 5.9Z",
  ),
  settings: solid(`${GEAR}M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z`),
};

/** 2 units at 20 px and up; heavier below, where a thin line would fade. */
export function strokeFor(size: number): number {
  return size >= 20 ? 2 : size >= 16 ? 2.3 : 2.6;
}

/** The icon for a saved place. */
export function placeIcon(slot: string): IconName {
  return slot === "home" ? "home" : slot === "work" ? "work" : slot === "tus" ? "school" : slot === "station" ? "train" : "star";
}

export function Icon({ name, size = 20, filled = false }: { name: IconName; size?: number; filled?: boolean }) {
  return (
    <svg
      className="icon"
      data-icon={name}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeFor(size)}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {(filled && FILLED[name]) || PATHS[name]}
    </svg>
  );
}

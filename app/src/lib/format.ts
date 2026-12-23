// Shared formatting utilities (#282). One place for durations, distances, uncertainty radii,
// feed ages and countdowns, so every screen words them the same way. These match the
// helpers they replace: `fmtRadius`/`fmtDist` (MapView), `ageText` (LiveBus) and
// `countdown` (ui.tsx).

/** Text made safe to place in HTML. Leaflet tooltips and divIcons take HTML strings, and place
 * names come from OpenStreetMap (anyone can edit them) or the user. */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const finite = (n: number): number => (Number.isFinite(n) ? n : 0);

/** "45 s" / "12 min" / "1 h" / "2 h 5 min". Seconds only under a minute. */
export function fmtDuration(seconds: number): string {
  // Round first, so 59.6 s reads "1 min", never "60 s".
  const s = Math.round(Math.max(0, finite(seconds)));
  if (s < 60) return `${s} s`;
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const rest = min % 60;
  return rest ? `${h} h ${rest} min` : `${h} h`;
}

/** "350 m" / "1.2 km". Metres are whole; kilometres one decimal. */
export function fmtDistance(metres: number): string {
  const m = Math.max(0, finite(metres));
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`;
}

/** Uncertainty radius: "±350 m" (nearest 10 m) / "±1.1 km". */
export function fmtRadius(metres: number): string {
  const m = Math.max(0, finite(metres));
  return m >= 1000 ? `±${(m / 1000).toFixed(1)} km` : `±${Math.round(m / 10) * 10} m`;
}

/** Feed age: "5 s ago" (5 s steps, never below 5) / "3 min ago". 58 s reads "1 min ago", not "60 s ago". */
export function fmtAge(seconds: number): string {
  const s = Math.max(0, finite(seconds));
  const step = Math.max(5, Math.round(s / 5) * 5);
  return step < 60 ? `${step} s ago` : `${Math.max(1, Math.floor(s / 60))} min ago`;
}

/** "now" / "in 12 min" / "in 2 h" / "in 2 h 5 min". */
export function fmtCountdown(seconds: number): string {
  const min = Math.round(finite(seconds) / 60);
  if (min <= 0) return "now";
  if (min < 60) return `in ${min} min`;
  const rest = min % 60;
  return `in ${Math.floor(min / 60)} h${rest ? ` ${rest} min` : ""}`;
}

/** Route names in counting order: 70, 72, 190. */
export const byNumber = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

/** The front of the bus says "Bealnamulla", its stops "Bellanamullia": one place, one spelling. */
export const headsignText = (h: string) => h.replace(/Bealnamulla/g, "Bellanamullia");

/** Minutes between two times as they are shown, so the sum always matches the clock. */
export const shownLength = (fromS: number, toS: number) => fmtDuration((Math.round(toS / 60) - Math.round(fromS / 60)) * 60);

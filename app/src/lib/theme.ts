// Light or dark, as the phone is set, or as chosen in Settings. The colours themselves are CSS
// variables in styles.css; canvas drawing on the map asks `paper()` and `inkLine()` here.
import { Capacitor, registerPlugin } from "@capacitor/core";
import { useSyncExternalStore } from "react";
import { BUS_COLORS, PICKED, ROUTE_COLORS, ROUTE_NEUTRAL } from "../brand";
import { load, save } from "./storage";

export type ThemeChoice = "auto" | "light" | "dark";
export type Theme = "light" | "dark";
export const THEME_KEY = "theme";
/** `--surface` of each theme: the bars at the top and bottom of the screen continue it. */
export const SURFACE: Record<Theme, string> = { light: "#FFFFFF", dark: "#1A2230" };
const GROUND: Record<Theme, string> = { light: "#F3F5F9", dark: "#0C1018" };

/** Colours the Android system bars, which the page cannot reach. */
const Bars = registerPlugin<{ paint(c: { top: string; bottom: string; light: boolean }): Promise<void> }>("Bars");

const darkQuery = () => (typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null);
const listeners = new Set<() => void>();
let current: Theme = "light";
let overMap = false;

export const getThemeChoice = (): ThemeChoice => {
  const c = load<string>(THEME_KEY, "auto");
  return c === "light" || c === "dark" ? c : "auto";
};
export const resolveTheme = (choice: ThemeChoice, phoneDark: boolean): Theme => (choice === "auto" ? (phoneDark ? "dark" : "light") : choice);
export const getTheme = (): Theme => current;

export function applyTheme(choice: ThemeChoice = getThemeChoice()): void {
  current = resolveTheme(choice, darkQuery()?.matches ?? false);
  const root = document.documentElement;
  root.dataset.theme = current;
  root.style.background = GROUND[current];
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", GROUND[current]);
  paintBars();
  listeners.forEach((f) => f());
}

function paintBars(): void {
  if (!Capacitor.isNativePlatform()) return;
  void Bars.paint({ top: (overMap ? SURFACE : GROUND)[current], bottom: SURFACE[current], light: current === "light" }).catch(() => {});
}

/** Where the page cannot reach under the clock, the bar there continues whatever is below it. */
export function setOverMap(on: boolean): void {
  if (on === overMap) return;
  overMap = on;
  paintBars();
}

export function setThemeChoice(choice: ThemeChoice): void {
  save(THEME_KEY, choice);
  applyTheme(choice);
}

export function initTheme(): void {
  applyTheme();
  darkQuery()?.addEventListener?.("change", () => applyTheme());
}

export function useTheme(): Theme {
  return useSyncExternalStore((f) => { listeners.add(f); return () => void listeners.delete(f); }, getTheme);
}

/** Lines need more light than labels do to stand out on the dark map. */
const ON_DARK: Record<string, string> = { [PICKED]: "#4C8DFF", [ROUTE_COLORS.A1]: "#22A9C9", [ROUTE_COLORS.A2]: "#B983EE", [ROUTE_NEUTRAL]: "#8A9BB8",
  [BUS_COLORS.green]: "#66BA7A", [BUS_COLORS.sea]: "#62B6A9", [BUS_COLORS.steel]: "#62ABEC", [BUS_COLORS.indigo]: "#9499FA", [BUS_COLORS.orchid]: "#D582CE", [BUS_COLORS.pink]: "#E37EB5", [BUS_COLORS.olive]: "#9EAE5B" };
/** A route's colour as a line or a dot on the map. */
export const onMap = (color: string): string => (current === "dark" ? ON_DARK[color] ?? color : color);
/** Behind lines and inside dots on the map. */
export const paper = (): string => (current === "dark" ? "#10151E" : SURFACE.light); // the land of the dark map
/** Walking lines and other plain marks on the map. */
export const inkLine = (): string => (current === "dark" ? "#DCE3EF" : "#33405A");

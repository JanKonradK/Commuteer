// #339 Nightly visual regression suite (non-gating): 390x844 dark viewport with
// stubbed map tiles and deterministic fixture feeds, 0.2% maxDiffPixelRatio.
import { expect, test, type Page } from "@playwright/test";

const BASE_URL = process.env.BASE_URL ?? "http://127.0.0.1:4173";
const MAX_DIFF_PIXEL_RATIO = 0.002; // 0.2%

// 1x1 solid obsidian (#0B0B10) PNG for deterministic map tiles.
const OBSIDIAN_TILE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR4nGNgYGZgAAABAAEE763/AAAAAElFTkSuQmCC",
  "base64",
);

const LIVE_BUS_FIXTURE = {
  feed_timestamp: 1793178000, // 2026-10-28T09:00:00Z
  vehicles_timestamp: 1793178000,
  trips: {
    "T-A1-0900": {
      route: "A1",
      delay: 120,
      stops: [],
    },
    "T-A2-0905": {
      route: "A2",
      delay: 0,
      stops: [],
    },
  },
  vehicles: {
    "T-A1-0900": {
      id: "V-A1",
      lat: 53.4239,
      lon: -7.9407,
      bearing: 90,
      speed: 8.5,
      t: 1793177990,
      date: "20261028",
      seq: 3,
      status: 2,
    },
    "T-A2-0905": {
      id: "V-A2",
      lat: 53.4285,
      lon: -7.9312,
      bearing: 270,
      speed: 6.2,
      t: 1793177992,
      date: "20261028",
      seq: 2,
      status: 2,
    },
  },
};

const WEATHER_FIXTURE = {
  latitude: 53.4239,
  longitude: -7.9407,
  timezone: "Europe/Dublin",
  hourly: {
    time: ["2026-10-28T09:00", "2026-10-28T10:00", "2026-10-28T11:00"],
    temperature_2m: [11.2, 11.8, 12.4],
    precipitation_probability: [15, 20, 10],
    precipitation: [0.0, 0.0, 0.0],
    weather_code: [2, 3, 2],
    wind_speed_10m: [14.0, 15.2, 12.8],
  },
  minutely_15: {
    time: ["2026-10-28T09:00", "2026-10-28T09:15"],
    precipitation: [0.0, 0.0],
    precipitation_probability: [15, 15],
  },
};

const IRISH_RAIL_EMPTY_XML = '<?xml version="1.0" encoding="utf-8"?><ArrayOfObjStationData />';

test.use({
  viewport: { width: 390, height: 844 },
  colorScheme: "dark",
  reducedMotion: "reduce",
  timezoneId: "Europe/Dublin",
  locale: "en-IE",
});

async function stubNetworkAndClock(page: Page): Promise<void> {
  // Pin clock to 2026-10-28 09:00:00 Europe/Dublin for stable countdowns & schedules.
  await page.clock.install({ time: new Date("2026-10-28T09:00:00Z") });

  // Enable M6 glass + island flags in localStorage before app boot.
  await page.addInitScript(() => {
    localStorage.setItem(
      "commuteer:v2:flags",
      JSON.stringify({ glass: true, island: true, cartoTiles: true }),
    );
  });

  // Stub map tiles (CARTO + OSM).
  await page.route(/cartocdn\.com|tile\.openstreetmap\.org/i, (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/png",
      body: OBSIDIAN_TILE_PNG,
    }),
  );

  // Stub live bus feed & data-bundle manifest.
  await page.route(/lambda-url|bus_live|\?bbox=|\?trips=/i, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(LIVE_BUS_FIXTURE),
    }),
  );

  // Stub Open-Meteo weather.
  await page.route(/open-meteo\.com/i, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(WEATHER_FIXTURE),
    }),
  );

  // Stub Irish Rail realtime XML.
  await page.route(/irishrail\.ie|\/irishrail\//i, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/xml",
      body: IRISH_RAIL_EMPTY_XML,
    }),
  );

  // Stub Nominatim & OSRM so no external traffic leaks.
  await page.route(/nominatim\.openstreetmap\.org|routing\.openstreetmap\.de/i, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([]),
    }),
  );
}

test.describe("Visual regression (390x844 dark)", () => {
  test.beforeEach(async ({ page }) => {
    await stubNetworkAndClock(page);
  });

  test("map screen — collapsed sheet", async ({ page }) => {
    await page.goto(BASE_URL, { waitUntil: "networkidle" });
    await page.waitForTimeout(300);
    await expect(page).toHaveScreenshot("map-collapsed.png", {
      maxDiffPixelRatio: MAX_DIFF_PIXEL_RATIO,
    });
  });

  test("map screen — half & expanded sheet snaps", async ({ page }) => {
    await page.goto(BASE_URL, { waitUntil: "networkidle" });
    const handle = page.locator(".sheet-handle").first();
    if (await handle.isVisible()) {
      await handle.focus();
      await page.keyboard.press("ArrowUp");
      await page.waitForTimeout(200);
      await expect(page).toHaveScreenshot("map-sheet-half.png", {
        maxDiffPixelRatio: MAX_DIFF_PIXEL_RATIO,
      });

      await page.keyboard.press("ArrowUp");
      await page.waitForTimeout(200);
      await expect(page).toHaveScreenshot("map-sheet-expanded.png", {
        maxDiffPixelRatio: MAX_DIFF_PIXEL_RATIO,
      });
    }
  });

  test("timetables tab", async ({ page }) => {
    await page.goto(BASE_URL, { waitUntil: "networkidle" });
    const tab = page.getByRole("button", { name: /timetables/i }).first();
    if (await tab.isVisible()) {
      await tab.click();
      await page.waitForTimeout(300);
      await expect(page).toHaveScreenshot("timetables.png", {
        maxDiffPixelRatio: MAX_DIFF_PIXEL_RATIO,
      });
    }
  });

  test("settings and about screens", async ({ page }) => {
    await page.goto(BASE_URL, { waitUntil: "networkidle" });
    const settingsBtn = page.getByRole("button", { name: /settings/i }).first();
    if (await settingsBtn.isVisible()) {
      await settingsBtn.click();
      await page.waitForTimeout(300);
      await expect(page).toHaveScreenshot("settings.png", {
        maxDiffPixelRatio: MAX_DIFF_PIXEL_RATIO,
      });

      const aboutBtn = page.getByRole("button", { name: /about/i }).first();
      if (await aboutBtn.isVisible()) {
        await aboutBtn.click();
        await page.waitForTimeout(300);
        await expect(page).toHaveScreenshot("about.png", {
          maxDiffPixelRatio: MAX_DIFF_PIXEL_RATIO,
        });
      }
    }
  });
});

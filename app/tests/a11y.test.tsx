import { render } from "@testing-library/react";
import axe from "axe-core";
import { describe, expect, it, vi } from "vitest";
import { LiveIsland } from "../src/components/LiveIsland";
import { RideTimeline } from "../src/components/RideTimeline";
import { MapLegend } from "../src/map/MapLegend";
import { AboutView } from "../src/views/AboutView";
import { SettingsView } from "../src/views/SettingsView";
import { TimetablesView } from "../src/views/TimetablesView";

async function expectNoSeriousViolations(container: HTMLElement) {
  const results = await axe.run(container, {
    rules: {
      // happy-dom has no layout/computed colour engine for colour-contrast (covered by palette.test.ts)
      "color-contrast": { enabled: false },
      region: { enabled: false },
    },
  });
  const serious = results.violations.filter(
    (v) => v.impact === "serious" || v.impact === "critical",
  );
  expect(
    serious.map((v) => `${v.id} (${v.impact}): ${v.help}`),
    "Expected 0 serious/critical axe violations",
  ).toEqual([]);
}

describe("#336 automated a11y checks (axe-core)", () => {
  it("AboutView has 0 serious/critical violations", async () => {
    const { container } = render(<AboutView />);
    await expectNoSeriousViolations(container);
  });

  it("SettingsView has 0 serious/critical violations", async () => {
    const { container } = render(
      <SettingsView
        shuttles={[]}
        onShuttlesChange={() => {}}
        updates={{
          state: { kind: "idle" },
          check: () => Promise.resolve(),
          install: () => Promise.resolve(),
        }}
      />,
    );
    await expectNoSeriousViolations(container);
  });

  it("TimetablesView has 0 serious/critical violations", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const { container } = render(<TimetablesView shuttles={[]} onOpenSettings={() => {}} />);
    await expectNoSeriousViolations(container);
    vi.unstubAllGlobals();
  });

  it("LiveIsland, RideTimeline and MapLegend have 0 serious/critical violations", async () => {
    const { container } = render(
      <div>
        <LiveIsland
          force
          ride={{
            route: "A1",
            nextStop: "Golden Island",
            stopsAway: 3,
            etaMin: 6,
            speedKmh: 22,
            radiusM: 280,
            delayTrend: [0, 1, 1],
          }}
        />
        <RideTimeline
          alightSeq={2}
          position={0.4}
          stops={[
            { seq: 1, name: "Athlone Stn", etaMs: 1_700_000_000_000, passed: false },
            { seq: 2, name: "TUS", etaMs: 1_700_000_360_000, passed: false, p10Ms: 1_700_000_300_000, p90Ms: 1_700_000_480_000 },
          ]}
          alertRule={{ kind: "stops_before", stopsBefore: 1, haptic: true, sound: false, notification: true }}
          onAlertRuleChange={() => {}}
          onEndRide={() => {}}
        />
        <MapLegend open onClose={() => {}} />
      </div>,
    );
    await expectNoSeriousViolations(container);
  });
});

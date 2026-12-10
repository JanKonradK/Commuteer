import { beforeEach, describe, expect, it } from "vitest";
import {
  buildQaReport,
  clearQaLog,
  collectDeviceSpecs,
  exportQaReportJson,
  getQaEvents,
  isQaLogEnabled,
  logQaEvent,
  setQaLogEnabled,
} from "../src/lib/qaLog";

describe("qaLog: on-device QA specs and usage telemetry", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("is enabled by default and records bounded events", () => {
    expect(isQaLogEnabled()).toBe(true);
    logQaEvent("nav", "tab", { tab: "map" });
    logQaEvent("destination", "quick_tap", { name: "Work" });
    const events = getQaEvents();
    expect(events).toHaveLength(2);
    expect(events[0].category).toBe("nav");
    expect(events[1].detail?.name).toBe("Work");
  });

  it("stops recording when disabled and clears cleanly", () => {
    logQaEvent("radar", "fetch", { buses: 12 });
    setQaLogEnabled(false);
    logQaEvent("radar", "fetch", { buses: 15 });
    expect(getQaEvents()).toHaveLength(1);
    clearQaLog();
    expect(getQaEvents()).toHaveLength(0);
  });

  it("caps stored events at 500 entries", () => {
    for (let i = 0; i < 525; i++) {
      logQaEvent("map", "pan", { i });
    }
    const events = getQaEvents();
    expect(events).toHaveLength(500);
    expect(events[0].detail?.i).toBe(25);
    expect(events[499].detail?.i).toBe(524);
  });

  it("exports a structured JSON report with device specs and summary", () => {
    logQaEvent("planner", "plan", { ms: 2.1, count: 4 });
    logQaEvent("error", "fetch_fail", { status: 503 });
    const specs = collectDeviceSpecs();
    expect(specs.appVersion).toBeTruthy();
    expect(typeof specs.lowfx).toBe("boolean");

    const report = buildQaReport();
    expect(report.format).toBe("commuteer-qa-log/1");
    expect(report.summary.eventCount).toBe(2);
    expect(report.summary.errorCount).toBe(1);
    expect(report.summary.byCategory.planner).toBe(1);

    const parsed = JSON.parse(exportQaReportJson());
    expect(parsed.device.timeZone).toBeTruthy();
    expect(parsed.events).toHaveLength(2);
  });
});

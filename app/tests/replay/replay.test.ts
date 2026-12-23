// Golden replay (M0 baseline): one real weekday of live bus data (Wed 2026-10-28,
// exported from silver history by `python -m commuteer.buses.replay_export`) fed through
// radar, on-board co-pilot and planner at fixed times. A behaviour change in any of them
// shows up as a snapshot diff; update deliberately with `npx vitest run -u`.

import { join } from "node:path";
import pack from "../fixtures/pack-2026-10-28.json";
import type { BusPack } from "../../src/lib/buses";
import { loadReplay, placeFromStop, replayFetch, runAt, snapshotAt } from "./runner";

const replay = loadReplay(join(__dirname, "weekday-2026-10-28.json.gz"));
const busPack = pack as unknown as BusPack;
const ATHLONE_STN = "8330B455691";
const BALLYMAHON = "8290B1520801";

// Local (Irish) times on the replay day; the live window in the fixture is 07:54-09:28.
const TIMES = ["07:50", "08:05", "08:20", "08:40", "09:00", "09:20"];

describe("golden replay: Wed 2026-10-28", () => {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubGlobal("fetch", replayFetch(replay));
  });
  afterAll(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("fixture is a full weekday at 30 s cadence", () => {
    expect(replay.service_date).toBe("2026-10-28");
    expect(new Date(replay.service_date).getUTCDay()).toBe(3);
    expect(replay.interval_s).toBe(30);
    expect(replay.snapshots).toHaveLength(2880);
    const live = replay.snapshots.filter((s) => Object.keys(s.vehicles).length > 0);
    expect(live.length).toBeGreaterThan(100);
    expect(snapshotAt(replay, replay.snapshots[0].t - 1)).toBeNull();
  });

  for (const hm of TIMES) {
    it(`baseline at ${hm}`, async () => {
      const [h, m] = hm.split(":").map(Number);
      const result = await runAt({
        pack: busPack,
        at: new Date(2026, 9, 28, h, m),
        from: placeFromStop(busPack, ATHLONE_STN),
        to: placeFromStop(busPack, BALLYMAHON),
      });
      expect(result).toMatchSnapshot();
    });
  }
});

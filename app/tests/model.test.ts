import parity from "../src/model/parity-cases.json";
import modelJson from "../src/model/delay-model.json";
import { chanceWithin, DelayModel, erf, MODEL_FORMAT_PREFIX, type ModelJson } from "../src/lib/model";

const model = new DelayModel(modelJson as ModelJson);

describe("on-device model", () => {
  it("matches PyTorch's outputs on real held-out cases", () => {
    expect(parity.length).toBeGreaterThan(10);
    for (const c of parity) {
      const got = model.predictChange(c.categorical, c.numeric);
      got.forEach((v, i) => expect(v).toBeCloseTo(c.expected_change[i], 2));
    }
  });

  it("keeps percentiles in order", () => {
    for (const c of parity) {
      const [lo, mid, hi] = model.predictArrivalDelay(3, c.categorical, c.numeric);
      expect(lo).toBeLessThanOrEqual(mid);
      expect(mid).toBeLessThanOrEqual(hi);
    }
  });

  it("handles stations the model never saw", () => {
    const c = parity[0];
    const out = model.predictChange({ ...c.categorical, to_station: "NOWHERE" }, c.numeric);
    out.forEach((v) => expect(Number.isFinite(v)).toBe(true));
  });

  it("erf is accurate", () => {
    expect(erf(0)).toBeCloseTo(0, 6);
    expect(erf(1)).toBeCloseTo(0.8427008, 6);
    expect(erf(-2)).toBeCloseTo(-0.9953223, 6);
  });

  it("turns percentiles into a sensible chance", () => {
    expect(chanceWithin([0, 2, 4], 2)).toBeCloseTo(0.5);
    expect(chanceWithin([0, 2, 4], 4)).toBeCloseTo(0.9);
    expect(chanceWithin([0, 2, 4], 100)).toBe(0.95);
    expect(chanceWithin([0, 2, 4], -100)).toBe(0.05);
  });

  // #099: CI guard after every retrain.
  it("ships a supported format and a non-negative margin at inference", () => {
    expect(modelJson.format.startsWith(MODEL_FORMAT_PREFIX)).toBe(true);
    expect(model.margin).toBeGreaterThanOrEqual(0);
  });

  // #097: a calibration of -0.0008 min is treated as 0, never narrowing the range.
  it("clamps a negative conformal margin to 0", () => {
    const neg = new DelayModel({ ...(modelJson as ModelJson), conformal_margin_min: -0.0008 });
    expect(neg.margin).toBe(0);
    const c = parity[0];
    const [lo, , hi] = neg.predictArrivalDelay(0, c.categorical, c.numeric);
    const [clo, , chi] = neg.predictChange(c.categorical, c.numeric);
    expect(lo).toBeCloseTo(clo, 9);
    expect(hi).toBeCloseTo(chi, 9);
  });

  // #098: provenance fields are parsed when present, null when an older export lacks them.
  it("exposes model provenance", () => {
    const withMeta = new DelayModel({ ...(modelJson as ModelJson), trained_at: "2026-12-01T03:00:00Z", train_rows: 120_000, mae_min: 1.7 });
    expect(withMeta.provenance).toEqual({ format: modelJson.format, trainedAt: "2026-12-01T03:00:00Z", trainRows: 120_000, maeMin: 1.7 });
    const bare = { ...(modelJson as ModelJson) };
    delete bare.trained_at; delete bare.train_rows; delete bare.mae_min;
    expect(new DelayModel(bare).provenance).toMatchObject({ trainedAt: null, trainRows: null, maeMin: null });
  });
});

// The service runs on Irish time; tests and CI must too (see vite.config.ts and ci.yml).
describe("time zone", () => {
  it("is Europe/Dublin: IST (UTC+1) in summer, GMT in winter", () => {
    expect(new Date(2026, 6, 1).getTimezoneOffset()).toBe(-60);
    expect(new Date(2026, 11, 1).getTimezoneOffset()).toBe(0);
  });
});

import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { type RecorderStatus, recorderWarning, sizeText } from "../src/lib/tripRecorder";
import { TripRecorderSection } from "../src/views/TripRecorderSection";

const off: RecorderStatus = { enabled: false, running: false, recording: false, trips: 0, bytes: 0, always: true, unrestricted: true };
const on: RecorderStatus = { ...off, enabled: true, running: true };
const plugin = vi.hoisted(() => ({ status: vi.fn(), start: vi.fn(), stop: vi.fn(), share: vi.fn(), clear: vi.fn() }));
const platform = vi.hoisted(() => ({ name: "android" }));
vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: () => platform.name, isNativePlatform: () => platform.name === "android" },
  registerPlugin: () => plugin,
}));

beforeEach(() => {
  vi.clearAllMocks();
  platform.name = "android";
  plugin.status.mockResolvedValue(off);
});

it("says what still stops every trip from being caught", () => {
  expect(recorderWarning(off)).toBeNull();
  expect(recorderWarning(on)).toBeNull();
  expect(recorderWarning({ ...on, running: false })).toMatch(/Not running/);
  expect(recorderWarning({ ...on, always: false })).toMatch(/Allow all the time/);
  expect(recorderWarning({ ...on, unrestricted: false })).toMatch(/Unrestricted/);
  expect(sizeText(1500)).toBe("2 KB");
  expect(sizeText(2_340_000)).toBe("2.3 MB");
});

it("switches on, and shows why when Android refuses", async () => {
  plugin.start.mockRejectedValueOnce(new Error("The recorder needs precise location."));
  render(<TripRecorderSection />);
  const box = await screen.findByLabelText("Record my trips");
  await userEvent.click(box);
  expect((await screen.findByRole("alert")).textContent).toMatch(/precise location/);
  expect((box as HTMLInputElement).checked).toBe(false);
  plugin.start.mockResolvedValueOnce(on);
  await userEvent.click(box);
  expect((box as HTMLInputElement).checked).toBe(true);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("deletes only after a second tap", async () => {
  plugin.status.mockResolvedValue({ ...on, trips: 3, bytes: 500_000 });
  plugin.clear.mockResolvedValue(on);
  render(<TripRecorderSection />);
  await userEvent.click(await screen.findByText("Delete trips"));
  expect(plugin.clear).not.toHaveBeenCalled();
  await userEvent.click(screen.getByText("Delete all trips"));
  expect(plugin.clear).toHaveBeenCalledOnce();
  expect(screen.getByRole("status").textContent).toBe("No trips yet");
});

it("isn't shown on the web", async () => {
  platform.name = "web";
  const { container } = render(<TripRecorderSection />);
  await act(async () => undefined);
  expect(container.innerHTML).toBe("");
  expect(plugin.status).not.toHaveBeenCalled();
});

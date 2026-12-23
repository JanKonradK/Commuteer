// The trip recorder (TripRecorderService.java): saves the phone's position every second while you
// travel, on this phone only, to train better bus models. Runs without this web view.
import { Capacitor, registerPlugin } from "@capacitor/core";

export interface RecorderStatus {
  enabled: boolean;
  running: boolean;
  recording: boolean;
  /** Trips saved, including one being recorded. */
  trips: number;
  bytes: number;
  /** "Allow all the time" is granted: the recorder comes back after a restart. */
  always: boolean;
  /** Android's battery saving leaves the app alone. */
  unrestricted: boolean;
}

export const TripRecorder = registerPlugin<{
  status(): Promise<RecorderStatus>;
  start(): Promise<RecorderStatus>;
  stop(): Promise<RecorderStatus>;
  share(): Promise<void>;
  clear(): Promise<RecorderStatus>;
}>("TripRecorder");

export const recorderSupported = () => Capacitor.getPlatform() === "android";

export function sizeText(bytes: number): string {
  return bytes < 1_000_000 ? `${Math.ceil(bytes / 1000)} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** What still stops the recorder from catching every trip, or null. */
export function recorderWarning(s: RecorderStatus): string | null {
  if (!s.enabled) return null;
  if (!s.running) return "Not running. Check that precise location is allowed, then reopen the app.";
  if (!s.always) return "Set location to “Allow all the time”, or recording stops when the phone restarts.";
  if (!s.unrestricted) return "Battery saving may stop the recorder. Set the app’s battery use to “Unrestricted”.";
  return null;
}

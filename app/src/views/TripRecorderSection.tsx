import { useCallback, useEffect, useState } from "react";
import { type RecorderStatus, recorderSupported, recorderWarning, sizeText, TripRecorder } from "../lib/tripRecorder";

/** Settings: record every trip once a second, then share the files (Android only). */
export function TripRecorderSection() {
  const [status, setStatus] = useState<RecorderStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  const run = useCallback(async (action: () => Promise<RecorderStatus | void>) => {
    setError(null);
    try {
      const next = await action();
      if (next) setStatus(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStatus(await TripRecorder.status().catch(() => null));
    }
  }, []);

  useEffect(() => {
    if (!recorderSupported()) return;
    const refresh = () => {
      if (document.visibilityState === "visible") void run(() => TripRecorder.status());
    };
    refresh();
    // Back from a permission screen, or a trip ended meanwhile. The service starts just after.
    const onVisible = () => setTimeout(refresh, 500);
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [run]);

  if (!recorderSupported() || !status) return null;
  const warning = recorderWarning(status);
  return (
    <>
      <h2 className="group-title">Trip recorder</h2>
      <div className="group pad">
        <label className="inline">
          <input
            type="checkbox"
            checked={status.enabled}
            onChange={(e) => void run(() => (e.target.checked ? TripRecorder.start() : TripRecorder.stop()))}
          />
          Record my trips
        </label>
        <p className="muted hint" style={{ margin: 0 }}>
          Saves your position every second while you travel, including car trips. GPS is off between trips. Trips stay on this phone until you share them.
        </p>
        <span className="small" role="status">
          {status.trips === 0
            ? "No trips yet"
            : `${status.trips} trip${status.trips === 1 ? "" : "s"} · ${sizeText(status.bytes)}`}
          {status.recording ? " · recording now" : ""}
        </span>
        {warning && <p className="hint" style={{ margin: 0 }}>{warning}</p>}
        {error && <p className="hint" role="alert" style={{ margin: 0 }}>{error}</p>}
        {status.trips > 0 && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <button type="button" className="small-btn" onClick={() => void run(() => TripRecorder.share())}>
              Share trips
            </button>
            {confirming ? (
              <>
                <button
                  type="button"
                  className="small-btn"
                  onClick={() => {
                    setConfirming(false);
                    void run(() => TripRecorder.clear());
                  }}
                >
                  Delete all trips
                </button>
                <button type="button" className="small-btn" onClick={() => setConfirming(false)}>
                  Keep
                </button>
              </>
            ) : (
              <button type="button" className="small-btn" onClick={() => setConfirming(true)}>
                Delete trips
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}

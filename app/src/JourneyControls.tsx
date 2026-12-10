import { useEffect, useRef, useState } from "react";
import { Icon } from "./icons";
import type { BusPack } from "./lib/buses";
import type { Commute } from "./lib/commute";
import { followPhoneLocation, localDay, locate, routeKey, type JourneyState, type LocationFix } from "./lib/journey";
import { PROFILES, subscribeLocation } from "./lib/location";
import { isFixFresh, onResume, recoverOnResume } from "./lib/resume";
import type { Shuttle } from "./lib/shuttles";

/** GPS is the biggest battery cost: check often only while following a chosen journey. */
export const LOCATION_FOLLOWING_MS = PROFILES.following.intervalMs;
export const LOCATION_IDLE_MS = PROFILES.idle.intervalMs;

/** Follows the phone's location; shows a line only when location is unavailable. */
export function JourneyControls(props: {
  commute: Commute; pack: BusPack; shuttles: Shuttle[];
  state: JourneyState; places: [string, string, string, string]; onChange: (state: JourneyState) => void;
}) {
  const { state, commute } = props;
  const [fix, setFix] = useState<LocationFix | null>(null);
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState("");
  const fixRef = useRef(fix);
  fixRef.current = fix;
  const [retry, setRetry] = useState(0);
  const following = !!state.chosen;
  // #153: one shared watch (location.ts) under the `following` or `idle` profile instead of
  // this view's own 20/120 s polling. One immediate fix on open (and on Retry) surfaces a
  // denied permission as "Location off". Nothing runs while the app is hidden.
  useEffect(() => {
    let stopped = false;
    let busy = false;
    let sub: ReturnType<typeof subscribeLocation> | null = null;
    const onFix = (f: LocationFix) => { if (!stopped) { setFix(f); setError(""); } };
    const read = async () => {
      if (stopped || busy || document.visibilityState === "hidden") return;
      busy = true;
      try {
        const position = await locate();
        if (!stopped && document.visibilityState === "visible") onFix(position);
      } catch {
        if (!stopped) { setError("Phone location unavailable"); setFix(null); }
      } finally { busy = false; }
    };
    const watch = () => {
      if (stopped || sub || document.visibilityState === "hidden") return;
      sub = subscribeLocation(following ? "following" : "idle", onFix);
    };
    const unwatch = () => { sub?.stop(); sub = null; };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") unwatch();
      else watch();
    };
    document.addEventListener("visibilitychange", onVisibility);
    // #035: on resume drop a fix older than 45 s and ask for one fresh high-accuracy fix.
    const stopResume = onResume(() => {
      if (stopped || busy) return;
      busy = true;
      void recoverOnResume({
        getFix: () => fixRef.current,
        setFix: (f) => { if (!stopped) { setFix(f); if (f) setError(""); } },
        setLocating: (on) => { if (!stopped) setLocating(on); },
        locate: (o) => locate(o),
      }).finally(() => { busy = false; });
    });
    void read();
    watch();
    return () => { stopped = true; unwatch(); stopResume(); document.removeEventListener("visibilitychange", onVisibility); };
  }, [retry, following]);
  useEffect(() => {
    if (!fix || !isFixFresh(fix, 10 * 60_000) || state.route !== routeKey(commute) || state.day !== localDay(new Date())) return;
    const next = followPhoneLocation(state, commute, props.pack, fix);
    if (JSON.stringify(next) !== JSON.stringify(state)) props.onChange(next);
  }, [fix, state, commute, props.pack, props.onChange]);

  // Silent while location works; only a problem (or a resume re-fix) is worth a line.
  if (!error) {
    return locating ? (
      <div className="location" role="status">
        <Icon name="pin" size={16} />
        <span className="location-text locating-pulse">Locating…</span>
      </div>
    ) : null;
  }
  return (
    <div className="location off" role="status">
      <Icon name="pin" size={16} />
      <span className="location-text">Location off</span>
      <button className="link" onClick={() => setRetry((v) => v + 1)}>Retry</button>
    </div>
  );
}
